//! Validate the trusted roster before running any checkout. Snapshot all
//! CI summaries first so a config module cannot rewrite a later observation.
use super::assess::{self, Project, Report};
use super::checkout;
use super::model::Summary;
use crate::error::{Error, Result};
use crate::interaction::Notice;
use crate::invocation::Invocation;
use crate::json::{name, unique};
use crate::paths;
use crate::registry::candidate::Candidate;
use crate::selection::SHADCN;
use path_clean::PathClean;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    project: String,
    owner: String,
    profile: Option<String>,
    cwd: Option<String>,
    registry: Option<String>,
    artifact: Option<String>,
}

enum Origin {
    Checkout { root: PathBuf, registry: String },
    Artifact(PathBuf),
}

struct Row {
    project: Project,
    origin: Origin,
    warning: Option<&'static str>,
}

fn parse(value: Value, base: &Path) -> Result<Vec<Row>> {
    let values = match value {
        Value::Array(values) if !values.is_empty() => values,
        _ => {
            return Err(Error::validation(
                "Expected a non-empty JSON array of projects.",
            ));
        }
    };
    let mut names = HashSet::with_capacity(values.len());
    let mut rows = Vec::with_capacity(values.len());
    for (i, value) in values.into_iter().enumerate() {
        let index = i + 1;
        let invalid = || {
            Error::validation(format!(
                "Invalid project at row {index}. Provide project, owner, optional profile and either cwd with registry or artifact."
            ))
        };
        let fields = value.as_object().ok_or_else(invalid)?;
        // Use the same whitespace set as the SDK and the saved-report reader.
        // Do not turn a null profile into a missing profile.
        if !fields.values().all(|field| {
            field
                .as_str()
                .is_some_and(|s| name(s) && !s.chars().any(char::is_control))
        }) {
            return Err(invalid());
        }
        let entry: Entry = serde_json::from_value(value).map_err(|_| invalid())?;
        let origin = match (entry.cwd, entry.registry, entry.artifact) {
            (Some(cwd), Some(registry), None) => {
                let path = base.join(cwd).clean();
                Origin::Checkout {
                    root: paths::canonical(&path).unwrap_or(path),
                    registry,
                }
            }
            (None, None, Some(artifact)) => Origin::Artifact(base.join(artifact).clean()),
            _ => return Err(invalid()),
        };
        if !names.insert(entry.project.clone()) {
            return Err(Error::validation(format!(
                "Duplicate project at row {index}. Use unique project names."
            )));
        }
        let project = Project {
            project: entry.project,
            owner: entry.owner,
            profile: entry.profile,
            summary: Summary::default(),
        };
        rows.push(Row {
            project,
            origin,
            warning: None,
        });
    }
    Ok(rows)
}

#[cfg(unix)]
type Identity = (u64, u64);
#[cfg(not(unix))]
type Identity = same_file::Handle;

enum ReadError {
    Unreadable,
    Invalid,
    Duplicate,
}

fn read(
    path: &Path,
    seen: Option<&mut HashSet<Identity>>,
) -> std::result::Result<Value, ReadError> {
    let mut file = paths::open_regular(path).map_err(|_| ReadError::Unreadable)?;
    if let Some(seen) = seen {
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            let info = file.metadata().map_err(|_| ReadError::Unreadable)?;
            (info.dev(), info.ino())
        };
        #[cfg(not(unix))]
        let identity =
            same_file::Handle::from_file(file.try_clone().map_err(|_| ReadError::Unreadable)?)
                .map_err(|_| ReadError::Unreadable)?;
        if !seen.insert(identity) {
            return Err(ReadError::Duplicate);
        }
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|_| ReadError::Unreadable)?;
    unique(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).map_err(|_| ReadError::Invalid)
}

fn duplicate(index: usize) -> Error {
    Error::validation(format!(
        "Duplicate checkout and registry at row {index}. Check each pair once."
    ))
}

fn artifacts(rows: &mut [Row]) -> Result<()> {
    let mut paths = HashSet::new();
    let mut files = HashSet::new();
    let mut projects = HashSet::new();
    for (i, row) in rows.iter_mut().enumerate() {
        let index = i + 1;
        match &row.origin {
            Origin::Checkout { root, registry } => {
                if !projects.insert((root, registry)) {
                    return Err(duplicate(index));
                }
            }
            Origin::Artifact(path) => {
                let error = || {
                    Error::validation(format!(
                        "Duplicate artifact at row {index}. Provide a distinct CI artifact for each project."
                    ))
                };
                if !paths.insert(path) {
                    return Err(error());
                }
                match read(path, Some(&mut files)) {
                    Ok(value) => match Summary::decode(value) {
                        Some(report) => row.project.summary = report,
                        None => {
                            row.warning = Some(
                                "Expected a version 4 readiness summary. Regenerate the CI artifact.",
                            )
                        }
                    },
                    Err(ReadError::Duplicate) => return Err(error()),
                    Err(ReadError::Invalid) => {
                        row.warning = Some("Invalid JSON. Regenerate the CI artifact.")
                    }
                    Err(ReadError::Unreadable) => {
                        row.warning = Some(
                            "Cannot read the CI artifact. Check its path relative to the roster.",
                        )
                    }
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn run(args: &Invocation) -> Result<Report> {
    let ([roster], Some(candidate)) = (args.words.as_slice(), args.candidate.as_deref()) else {
        return Err(usage());
    };
    if roster.trim().is_empty() || candidate.trim().is_empty() {
        return Err(usage());
    }
    let roster = args.root.join(roster).clean();
    let input = read(&roster, None)
        .map_err(|_| Error::validation("Cannot read project roster. Supply a local JSON file."))?;
    let mut rows = parse(input, roster.parent().unwrap_or(&args.root))?;
    let id = Candidate::read(&args.root, candidate)?.id;
    let candidate = args.root.join(candidate).clean();
    artifacts(&mut rows)?;
    let mut sources = HashSet::new();
    let mut projects = Vec::with_capacity(rows.len());
    for (i, mut row) in rows.into_iter().enumerate() {
        let index = i + 1;
        if let Some(warning) = row.warning {
            args.ui().notify(Notice::ReviewRow(index, warning));
        }
        if let Origin::Checkout { root, registry } = row.origin {
            let (source, summary) = checkout::collect(index, &root, &registry, &candidate, args);
            if let Some(source) = source {
                let scope = (source == SHADCN).then_some(registry);
                if !sources.insert((root, source, scope)) {
                    return Err(duplicate(index));
                }
            }
            row.project.summary = summary;
        }
        projects.push(row.project);
    }
    Ok(assess::assess(&projects, &id, None))
}

fn usage() -> Error {
    Error::validation(
        "Use regpick review projects.json --candidate release.json [--format markdown|json].",
    )
}
