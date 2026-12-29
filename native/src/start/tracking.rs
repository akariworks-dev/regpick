//! Selection yields only a preview. A live track recomputes its evidence
//! under the writer lock and asks separately before saving originals.
use crate::error::{Error, Result};
use crate::invocation::Invocation;
use crate::plan::track;
use crate::prompt;
use crate::registry::shadcn;
use serde_json::Value;

pub fn choose_ui() -> Result<Vec<String>> {
    let args = crate::cli::parse(&["track".into()])?;
    let found = shadcn::discover(&args).map_err(|e| {
        Error::validation(format!(
            "Cannot discover shadcn files. Check the UI alias or enter a registry manually. {}",
            e.message
        ))
    })?;
    if found.names.is_empty() {
        return Err(Error::validation(format!(
            "No TypeScript components found in {}. Choose a registry manually.",
            found.directory
        )));
    }
    let scope = if found.scopes.len() == 1 {
        found.scopes[0].as_str()
    } else {
        let options = found
            .scopes
            .iter()
            .map(|name| (name.as_str(), name.as_str(), ""))
            .collect::<Vec<_>>();
        prompt::select("Which registry supplied the components?", &options)?
    };
    let question = format!(
        "Select names from {} to verify with {scope} (filenames are only suggestions)",
        found.directory
    );
    let picks = prompt::multiselect(
        &question,
        true,
        found.names.iter().map(|name| (name.as_str(), "")),
    )?;
    if picks.is_empty() {
        return Err(Error::validation("Select a component to verify."));
    }
    let mut args = vec!["preview".into(), "track".into(), "--".into(), scope.into()];
    args.extend(picks.into_iter().map(|i| found.names[i].clone()));
    Ok(args)
}

fn mismatches(report: &Value) -> impl Iterator<Item = &str> {
    report["components"]
        .as_array()
        .expect("tracking components")
        .iter()
        .filter(|c| c.get("existingBases").is_none())
        .flat_map(|c| c["files"].as_array().expect("files"))
        .filter(|f| {
            f["local"] != "missing"
                && matches!(f["evidence"].as_str(), Some("mismatch" | "not_in_commit"))
        })
        .filter_map(|f| f["path"].as_str())
}

pub fn guide(mut args: Invocation) -> Result<Option<Invocation>> {
    if !args.preview {
        return Err(Error::validation("Expected a tracking preview."));
    }
    loop {
        let report = track::run(&args)?;
        crate::terminal::track::render(&report);
        if report["status"] == "already_tracked" {
            return Ok(None);
        }
        if report["status"] == "ready" {
            let storage = prompt::select(
                "Verified. How should Regpick continue?",
                &[
                    ("stop", "Finish preview without saving", ""),
                    ("private", "Review private originals and lock records", ""),
                    (
                        "portable",
                        "Review shared originals in .regpick/bases and lock records",
                        "",
                    ),
                ],
            )?;
            if storage == "stop" {
                return Ok(None);
            }
            args.track_selection(report["commit"].as_str(), Some(storage));
            return Ok(Some(args));
        }
        let mut paths = mismatches(&report).peekable();
        if paths.peek().is_none() {
            return Err(Error::validation(
                "Resolve the blocked files before tracking. Nothing was saved.",
            ));
        }
        let commits = crate::history::candidates(&args.root, paths).unwrap_or_default();
        let mut options = vec![("stop", "Stop without tracking", "")];
        options.extend(
            commits
                .iter()
                .map(|(id, label)| (id.as_str(), label.as_str(), "")),
        );
        options.push(("manual", "Enter a Git revision", ""));
        let selected = prompt::select(
            "Verify this selection against a possible installation commit",
            &options,
        )?;
        let manual;
        let revision = match selected {
            "stop" => return Ok(None),
            "manual" => {
                manual = prompt::input("Installation commit or revision")?;
                manual.trim()
            }
            id => id,
        };
        if revision.is_empty() {
            return Err(Error::validation("A Git revision is required."));
        }
        args.track_selection(Some(revision), None);
    }
}
