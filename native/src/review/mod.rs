//! Validate the trusted roster before running any checkout. Snapshot all
//! CI summaries first so a config module cannot rewrite a later observation.
mod approval;
mod assess;
mod checkout;
mod compiler;
mod evidence;
mod inspection;
mod markdown;
mod model;
mod provenance;
mod release;
mod revisions;
mod roster;
mod schema;
mod table;
pub use approval::{Approval as RevisionApproval, Finding as RevisionFinding};
pub use assess::{Blocker as ReadinessBlocker, Report as ReadinessEvaluation, Row as ReadinessRow};
pub use evidence::{
    ProjectSummary, UpdateSummary, review_provenance, summarize_candidate, summarize_project,
    summarize_provenance, summarize_readiness, summarize_update,
};
pub use model::{
    Bases as BaseStatus, Candidate as CandidateSummary, Counts, Doctor as DoctorStatus, Health,
    Outcome, Provenance as ProvenanceSummary, Revision, Scope, Summary as ReadinessSummary,
    Types as TypecheckStatus,
};
pub use provenance::{PluginComparison, compare_plugin_versions, plugin_id};
pub use regpick_policy::Readiness as ReadinessDecision;
pub use release::{
    Comparison as RevisionComparison, External as RevisionProblems, Report as ReleaseReport,
    Row as ReleaseRow, evaluate_release,
};
pub use roster::{ReleasePolicy, ReviewProject};

use crate::error::{Error, Result};
use crate::interaction::Notice;
use crate::invocation::Invocation;
use crate::json::unique;
use crate::paths;
use crate::registry::candidate::Candidate;
use crate::selection::SHADCN;
use assess::Project;
use model::Summary;
use path_clean::PathClean;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

struct Options<'a> {
    roster: &'a str,
    candidate: &'a str,
    json: bool,
    limit: Option<usize>,
}

impl<'a> Options<'a> {
    fn parse(args: &'a Invocation) -> Result<Self> {
        let usage = || {
            Error::validation(
                "Use regpick review projects.json --candidate release.json [--format markdown|json].",
            )
        };
        let [roster] = args.words.as_slice() else {
            return Err(usage());
        };
        let candidate = args
            .candidate
            .as_deref()
            .filter(|_| !roster.trim().is_empty())
            .ok_or_else(usage)?;
        let json = match args.format.as_deref() {
            None | Some("markdown") => false,
            Some("json") => true,
            _ => return Err(usage()),
        };
        let limit = args
            .max_rows
            .as_deref()
            .map(|text| {
                text.parse::<usize>()
                    .ok()
                    .filter(|n| {
                        !json
                            && !text.starts_with('0')
                            && text.bytes().all(|b| b.is_ascii_digit())
                            && *n > 0
                            && (*n as u64) < (1 << 53)
                    })
                    .ok_or_else(|| {
                        Error::validation(
                            "Use --max-rows with a positive integer for Markdown only.",
                        )
                    })
            })
            .transpose()?;
        Ok(Self {
            roster,
            candidate,
            json,
            limit,
        })
    }
}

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
    let Value::Array(values) = value else {
        return Err(Error::validation(
            "Expected a non-empty JSON array of projects.",
        ));
    };
    if values.is_empty() {
        return Err(Error::validation(
            "Expected a non-empty JSON array of projects.",
        ));
    }
    let mut names = HashSet::new();
    values.into_iter().enumerate().map(|(i,value)|{
        let index=i+1;
        let invalid=||Error::validation(format!("Invalid project at row {index}. Provide project, owner, optional profile and either cwd with registry or artifact."));
        if !value.as_object().is_some_and(|o|o.values().all(|v|v.as_str().is_some_and(|s|!s.is_empty()&&s.trim()==s&&!s.chars().any(char::is_control)))){
            return Err(invalid());
        }
        let entry:Entry=serde_json::from_value(value).map_err(|_|invalid())?;
        let origin=match (entry.cwd,entry.registry,entry.artifact){
            (Some(cwd),Some(registry),None)=>{
                let path=base.join(cwd).clean();
                Origin::Checkout{root:crate::paths::canonical(&path).unwrap_or(path),registry}
            }
            (None,None,Some(artifact))=>Origin::Artifact(base.join(artifact).clean()),
            _=>return Err(invalid()),
        };
        if !names.insert(entry.project.clone()){
            return Err(Error::validation(format!("Duplicate project at row {index}. Use unique project names.")));
        }
        let project=Project{project:entry.project,owner:entry.owner,profile:entry.profile,summary:Summary::default()};
        Ok(Row{project,origin,warning:None})
    }).collect()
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

/// Evaluate v4 artifacts from an explicit trusted roster. Report data
/// cannot grant permission to apply a plan.
pub fn evaluate_readiness(
    rows: Vec<ReviewProject>,
    candidate: impl Into<String>,
    approval: Option<RevisionApproval>,
) -> Result<ReadinessEvaluation> {
    let id = candidate.into();
    let roster = roster::Roster::readiness(rows, id, approval)?;
    let id = roster.candidate.as_deref().expect("required for readiness");
    Ok(assess::assess(
        &roster.projects,
        id,
        roster.approval.as_ref(),
    ))
}

impl ReadinessEvaluation {
    /// Check the stored evidence before rendering it. A row limit affects
    /// presentation only. Blocked and incomplete projects appear first.
    pub fn markdown(&self, max_rows: Option<std::num::NonZeroUsize>) -> Result<String> {
        if !self.consistent() {
            return Err(Error::validation("Invalid readiness report."));
        }
        Ok(markdown::render(
            self,
            max_rows.map(std::num::NonZeroUsize::get),
        ))
    }
}

pub(crate) fn run(args: &Invocation) -> Result<(String, bool)> {
    let options = Options::parse(args)?;
    let roster = args.root.join(options.roster).clean();
    let input = read(&roster, None)
        .map_err(|_| Error::validation("Cannot read project roster. Supply a local JSON file."))?;
    let mut rows = parse(input, roster.parent().unwrap_or(&args.root))?;
    let id = Candidate::read(&args.root, options.candidate)?.id;
    let candidate = args.root.join(options.candidate).clean();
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
    let report = assess::assess(&projects, &id, None);
    let output = if options.json {
        let mut line = serde_json::to_string(&report).expect("serializable readiness report");
        line.push('\n');
        line
    } else {
        markdown::render(&report, options.limit)
    };
    Ok((output, report.ok))
}
