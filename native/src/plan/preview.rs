use super::change::{Change, File};
use super::installation::Prepared;
use super::request::{Kind, Request};
use crate::error::Result;
use crate::myers::Line;
use crate::packages;
use crate::selection::{SHADCN, qualified};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;
use std::time::{Duration, Instant};

/// The v1 schema uses the jsdiff hunk format, including counts for one
/// line, original CRLF terminators, and an explicit marker for a missing LF.
pub fn patch(path: &str, exists: bool, old: &str, new: &str) -> Option<String> {
    let deadline = Instant::now() + Duration::from_secs(1);
    let from = if exists {
        format!("a/{path}")
    } else {
        "/dev/null".into()
    };
    let mut output = format!("{}\n--- {from}\n+++ b/{path}\n", "=".repeat(67));
    let before = old.split_inclusive('\n').collect::<Vec<_>>();
    let after = new.split_inclusive('\n').collect::<Vec<_>>();
    let lines = crate::myers::script(&before, &after, deadline)?;
    let (mut i, mut j, mut cursor) = (0, 0, 0);
    const CONTEXT: usize = 3;
    while let Some(first) = lines[cursor..].iter().position(|&line| line != Line::Keep) {
        let skip = first.saturating_sub(CONTEXT);
        i += skip;
        j += skip;
        let start = cursor + skip;
        let mut end = cursor + first + 1;
        for (index, &op) in lines.iter().enumerate().skip(end) {
            if index - end > CONTEXT * 2 {
                break;
            }
            if op != Line::Keep {
                end = index + 1;
            }
        }
        cursor = lines.len().min(end + CONTEXT);
        let hunk = &lines[start..cursor];
        let old = hunk.iter().filter(|&&line| line != Line::Insert).count();
        let new = hunk.iter().filter(|&&line| line != Line::Delete).count();
        writeln!(
            output,
            "@@ -{},{old} +{},{new} @@",
            i + usize::from(old != 0),
            j + usize::from(new != 0)
        )
        .ok()?;
        for &line in hunk {
            let (prefix, text) = match line {
                Line::Keep => (' ', before[i]),
                Line::Delete => ('-', before[i]),
                Line::Insert => ('+', after[j]),
            };
            i += usize::from(line != Line::Insert);
            j += usize::from(line != Line::Delete);
            output.push(prefix);
            output.push_str(text);
            if !text.ends_with('\n') {
                output.push_str("\n\\ No newline at end of file\n");
            }
        }
    }
    Some(output)
}

pub fn file_diff(root: &Path, file: &File) -> Result<Option<String>> {
    Ok(patch(
        &file.path,
        file.before.is_some(),
        &file.read(root)?,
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
        if request.args.has("diff") && !matches!(action, "sync" | "preserve") {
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
    if request.args.has("typecheck") {
        result["typecheck"] = super::typecheck::check(request, plan);
    }
    plan.documents.attach(&mut result, request.args.has("diff"));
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
        if request.args.has("explain") {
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
            .has("typecheck")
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

pub fn conflicts(request: &Request<'_>, plan: &Prepared) -> Value {
    let mut conflicts = vec![];
    for change in plan.session.changes.iter().rev().filter(|c| c.changed) {
        for file in change.files.iter().filter(|f| f.conflict()) {
            conflicts.push(json!({"kind":"file","id":file.conflict_id(request.kind,&change.source,&change.item.name),
                "component":change.item.name,"path":file.path,"reason":file.issue.map(|i|i.name()).unwrap_or("local")}));
        }
    }
    let file_count = conflicts.len();
    let css = plan
        .documents
        .conflicts
        .iter()
        .filter(|row| row["kind"] == "css-variable")
        .count();
    let json_count = plan.documents.conflicts.len() - css;
    conflicts.extend(plan.documents.conflicts.iter().cloned());
    let mut owners: HashMap<&str, HashSet<&str>> = HashMap::new();
    if !plan.resolution.conflicts.is_empty() {
        for (key, record) in &plan.next.components {
            for raw in record
                .dependencies
                .iter()
                .chain(&record.dev_dependencies)
                .flatten()
            {
                owners.entry(packages::spec(raw).0).or_default().insert(key);
            }
        }
    }
    for issue in &plan.resolution.conflicts {
        let mut keys = owners[issue.package.as_str()]
            .iter()
            .copied()
            .collect::<Vec<_>>();
        keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        conflicts.push(
            json!({"kind":"package","name":issue.package,"reason":issue.reason,"owners":keys}),
        );
    }
    let unverified: Vec<_> = plan
        .resolution
        .warnings
        .iter()
        .map(|w| &w.package)
        .collect();
    json!({"schemaVersion":1,"command":"conflicts","operation":request.kind.name(),"status":"reviewed","total":conflicts.len(),
        "counts":{"file":file_count,"css-variable":css,"json-property":json_count,"package":plan.resolution.conflicts.len()},
        "conflicts":conflicts,"unverifiedPackages":unverified})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unified_diff_retains_missing_newline_markers() {
        let text = patch("file", false, "", "hello").unwrap();
        assert!(text.ends_with(
            "--- /dev/null\n+++ b/file\n@@ -0,0 +1,1 @@\n+hello\n\\ No newline at end of file\n"
        ));
        assert!(
            patch("file", true, "x\n", "")
                .unwrap()
                .contains("@@ -1,1 +0,0 @@\n-x\n")
        );
    }
}
