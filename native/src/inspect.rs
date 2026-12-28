use crate::cli::{Args, field};
use crate::error::{Error, Result};
use crate::paths::{JOURNAL, Location, WRITER, locate, metadata};
use crate::state::State;
use regpick_policy::{Status, status};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;

pub fn inspect(args: &Args) -> Result<Value> {
    let root = &args.root;
    let snapshot = State::load(root)?;
    let records = &snapshot.state.components;
    let mut issues = Vec::new();
    let mut components = Vec::new();
    for path in [WRITER, JOURNAL] {
        if metadata(&root.join(path))?.is_some() {
            issues.push(json!({"code":"pending_operation","path":path}));
        }
    }

    let mut locations: HashMap<&str, Location> = HashMap::new();
    let mut owners: HashMap<_, (&str, &str)> = HashMap::new();
    for (owner, record) in records {
        if ["cssVariables", "jsonProperties"].iter().any(|key| {
            record
                .extra
                .get(*key)
                .and_then(Value::as_array)
                .is_some_and(|v| !v.is_empty())
        }) {
            return Err(Error::validation(
                "This project requires document member inspection.",
            ));
        }
        for file in &record.files {
            let path = &file.path;
            let location = locate(root, path)?;
            if let Some((prior, alias)) = owners.insert(location.resolved.clone(), (owner, path)) {
                if prior != owner {
                    return Err(Error::validation(format!(
                        "Multiple registry files target the same path: {path} is already owned by {prior} (requested by {owner})."
                    )));
                }
                if path != alias {
                    return Err(Error::validation(format!(
                        "Multiple resource paths target the same file: {alias} and {path}."
                    )));
                }
                return Err(Error::validation(format!(
                    "Multiple registry files target the same path: {path}"
                )));
            }
            locations.insert(path, location);
        }
    }
    for record in records.values() {
        let identity = json!({"name":record.name, "source":record.source});
        if record.source.is_none() {
            issues.push(json!({"code":"missing_source","component":identity}));
        }
        let mut files = vec![];
        for file in &record.files {
            let path = file.path.as_str();
            let location = &locations[path];
            let tracked_parent = location
                .resolved
                .ancestors()
                .skip(1)
                .find_map(|dir| owners.get(dir).map(|p| p.1))
                .filter(|&p| locations[p].blocked_by.is_none());
            let conflict = if let Some(blocker) = &location.blocked_by {
                let reason = if Path::new(blocker) == Path::new(path) {
                    "directory"
                } else {
                    "parent_file"
                };
                Some((blocker.as_str(), reason))
            } else {
                tracked_parent.map(|p| (p, "tracked_parent"))
            };
            if let Some((blocking, reason)) = conflict {
                issues.push(json!({"code":"path_conflict","component":identity,"path":path,"blockingPath":blocking,"reason":reason}));
            }
            let state = if location.blocked_by.is_some() {
                "blocked"
            } else {
                match status(file.digest(), location.hash()?) {
                    Status::Missing => "missing",
                    Status::Unknown => "unknown",
                    Status::Modified => "modified",
                    Status::Clean => "clean",
                }
            };
            if matches!(state, "missing" | "unknown") {
                let code = if state == "missing" {
                    "missing_file"
                } else {
                    "unknown_hash"
                };
                issues.push(json!({"code":code,"component":identity,"path":path}));
            }
            files.push(json!({"path":path,"status":state}));
        }
        for path in record.skipped() {
            files.push(json!({"path":path,"status":"skipped"}));
        }
        components.push(json!({"name":record.name,"source":record.source,"version":record.version,"files":files}));
    }
    Ok(json!({"schemaVersion":1,"command":args.command,
        "status":if issues.is_empty() {"ok"} else {"issues_found"},
        "components":components, "issues":issues, "warnings":[]}))
}

pub fn render(result: &Value) {
    let components = result["components"].as_array().expect("inspection");
    if components.is_empty() {
        println!("No components tracked. Existing files are outside this check.");
    }
    for record in components {
        println!(
            "{} @ {} ({})",
            field(record["name"].as_str().unwrap_or_default()),
            field(record["version"].as_str().unwrap_or("unknown")),
            field(
                record["source"]
                    .as_str()
                    .unwrap_or("missing registry source")
            )
        );
        for file in record["files"].as_array().expect("files") {
            println!(
                "  {:10} {}",
                file["status"].as_str().unwrap_or_default(),
                field(file["path"].as_str().unwrap_or_default())
            );
        }
    }
    for issue in result["issues"].as_array().expect("issues") {
        let path = field(issue["path"].as_str().unwrap_or_default());
        match issue["code"].as_str() {
            Some("path_conflict") => println!(
                "Path conflict at {path}. Back up local edits and review regpick remove <name> --dry-run before confirming."
            ),
            Some("pending_operation") => {
                println!("{path} present. A write may be active or interrupted.")
            }
            _ => {}
        }
    }
}
