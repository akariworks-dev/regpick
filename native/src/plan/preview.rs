use super::change::{Change, File};
use super::installation::Prepared;
use super::request::{Kind, Request};
use crate::error::Result;
use crate::selection::{SHADCN, qualified};
use regpick_merge::patch;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;

pub fn file_diff(root: &Path, file: &File) -> Result<Option<String>> {
    // The public diff is independent of the three-way merge limit.
    let Some(local) = file.read(root, regpick_merge::MAX_PATCH_BYTES)? else {
        return Ok(None);
    };
    Ok(patch(
        &file.path,
        file.before.is_some(),
        &local,
        file.planned(),
    ))
}

fn component(request: &Request<'_>, plan: &Prepared, c: &Change) -> Result<Value> {
    let mut details = vec![];
    let (mut created, mut modified, mut conflicts) = (0, 0, 0);
    for f in &c.files {
        let action = f.action();
        match action {
            "create" => created += 1,
            "replace" | "merge" => modified += 1,
            "conflict" => conflicts += 1,
            _ => {}
        }
        let mut row = json!({"action":action,"path":f.path});
        if let Some(issue) = f.issue {
            row["mergeIssue"] = issue.name().into();
        }
        if request.args.diff && !matches!(action, "sync" | "preserve") {
            row["diff"] = json!(file_diff(&request.args.root, f)?);
            if let Some(suggestion) = &f.suggestion {
                row["suggestion"] = json!(suggestion);
            }
        }
        details.push(row);
    }
    for path in &c.detached {
        details.push(json!({"action":"untrack","path":path}));
    }
    let current = plan
        .session
        .previous
        .state
        .components
        .get(&c.key)
        .and_then(|r| r.version.as_deref());
    let mut result = json!({"name":c.item.name,"source":c.source,"currentVersion":current,"availableVersion":c.item.version,
        "files":{"created":created,"modified":modified,"conflicts":conflicts,"details":details}});
    if c.record.portable_bases == Some(true) {
        result["portableBases"] = true.into();
    }
    if let Some(deps) = &c.registry_dependencies {
        result["registryDependencies"] = deps.clone();
    }
    Ok(result)
}

pub fn preview(request: &Request<'_>, plan: &Prepared) -> Result<Value> {
    let session = &plan.session;
    let components = session
        .changes
        .iter()
        .filter(|c| c.changed)
        .map(|c| component(request, plan, c))
        .collect::<Result<Vec<_>>>()?;
    let status = match request.kind {
        Kind::Add => "preview",
        _ if components.is_empty() => "up_to_date",
        _ => "updates_available",
    };
    let mut result = json!({"schemaVersion":1,"command":request.kind.name(),"status":status,"components":components,
        "skipped":session.skipped,"packages":plan.resolution.packages,"warnings":plan.resolution.warnings});
    if request.args.typecheck {
        result["typecheck"] = super::typecheck::check(request, plan);
    }
    plan.documents.attach(&mut result, request.args.diff);
    if let Some(reason) = session.reason(request) {
        result["reason"] = reason.into();
    }
    if request.kind == Kind::Update {
        let sources = session
            .changes
            .iter()
            .map(|c| {
                let source = c.source.as_str();
                if source == SHADCN {
                    qualified(&c.item.name)
                        .map(|(scope, _)| scope)
                        .unwrap_or(source)
                } else {
                    source
                }
            })
            .collect::<HashSet<_>>();
        result["scope"] = json!({"components":session.changes.len(),"registries":sources.len()});
        if request.args.explain {
            result["provenance"]=Value::Array(session.changes.iter().map(|c|json!({
                "component":c.item.name,"source":c.source,"adapter":c.item.origin.adapter,"version":c.item.version,"changed":c.changed,"plugins":session.plugins.uses(c)})
            ).collect());
        }
        if let Some(id) = &session.candidate {
            result["candidateId"] = json!(id);
            result["externalDependencies"] = json!(session.external);
        }
        let checked = request
            .args
            .typecheck
            .then(|| result["typecheck"]["status"] == "passed");
        if let Some(id) = plan.id
            && regpick_policy::review_plan(
                false,
                session.candidate.is_some(),
                checked,
                request.expected,
                Some(id),
            ) == regpick_policy::ReviewAction::ShowId
        {
            result["planId"] = hex::encode(id).into();
        }
    }
    Ok(result)
}
