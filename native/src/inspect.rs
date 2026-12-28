use crate::output;
mod render;
use crate::documents::{Documents, Scope};
use crate::error::Result;
use crate::invocation::Invocation;
use crate::layout::{Access, Layout};
use crate::paths::{JOURNAL, WRITER, metadata};
use crate::state::State;
use regpick_policy::{Status, status};
pub use render::{bases as render_bases, render};
use serde_json::{Value, json};
use std::path::Path;

pub fn inspect(args: &Invocation) -> Result<Value> {
    Ok(snapshot(args)?.0)
}

pub(crate) fn snapshot(args: &Invocation) -> Result<(Value, Option<regpick_policy::Digest>)> {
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

    let bases = args.bases;
    let mut audit = crate::bases::Audit::new(root, bases);
    let layout = Layout::read(root, &snapshot.state, Access::Inspect(args.extensions))?;
    let locations = &layout.locations;
    let documents = Documents::plan(
        root,
        &snapshot.state,
        &snapshot.state,
        Scope::Inspect,
        &layout,
        &mut vec![],
    )?;
    issues.extend(documents.drift());
    for record in records.values() {
        let identity = json!({"name":record.name, "source":record.source});
        if record.source.is_none() {
            issues.push(json!({"code":"missing_source","component":identity}));
        }
        let mut files = vec![];
        let portable = record.portable_bases == Some(true);
        let report = (args.command == crate::invocation::Command::Doctor && (bases || portable))
            .then(|| audit.inspect(root, record));
        for (index, file) in record.files.iter().enumerate() {
            let path = file.path.as_str();
            let location = &locations[path];
            let tracked_parent = layout
                .parent(&location.resolved)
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
            if let Some(report) = &report
                && portable
                && file.hash.is_some()
                && report.files[index].status != "verified"
            {
                let code = if report.files[index].status == "missing" {
                    "missing_portable_base"
                } else {
                    "invalid_portable_base"
                };
                issues.push(json!({"code":code,"component":identity,"path":path}));
            }
            files.push(json!({"path":path,"status":state}));
        }
        for path in record.skipped() {
            files.push(json!({"path":path,"status":"skipped"}));
        }
        let mut component = json!({"name":record.name,"source":record.source,"version":record.version,"files":files});
        if bases {
            component["mergeBases"] = json!(report);
        }
        components.push(component);
    }
    let mut warnings = vec![];
    if args.command == crate::invocation::Command::Doctor {
        let graph = crate::graph::Installed::read(root, &snapshot.state, None)?;
        issues.extend(graph.issues());
        let declared =
            crate::packages::Declared::read(root, &mut crate::inputs::Inputs::default())?;
        let plan = crate::packages::resolve(
            records.values().map(crate::packages::Requirements::from),
            &declared,
            None,
            None,
        );
        issues.extend(plan.conflicts.iter().map(crate::packages::Issue::finding));
        warnings = plan.warnings;
        issues.extend(
            plan.packages
                .all()
                .map(|spec| json!({"code":"missing_package","spec":spec})),
        );
    }
    let mut result = json!({"schemaVersion":1,"command":args.command.name(),
        "status":if issues.is_empty() {"ok"} else {"issues_found"},
        "components":components, "issues":issues, "warnings":warnings});
    if bases {
        result["mergeBases"] = audit.summary(snapshot.hash);
        if !args.machine
            && !issues
                .iter()
                .any(|issue| issue["code"] == "pending_operation")
            && let Some((total, head)) =
                crate::bases::inventory(root, &snapshot, audit.tree.as_ref())
        {
            let note = head
                .map(|n| n.to_string())
                .unwrap_or_else(|| "unknown".into());
            output::line!(
                "Portable base files outside the current lockfile: {total}. Present in Git HEAD: {note}. Other revisions may need them. Review .regpick/bases before committing."
            );
        }
    }
    Ok((result, snapshot.hash))
}
