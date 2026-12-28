use super::change::{Change, File};
use super::installation::Prepared;
use super::request::{Kind, Request};
use crate::cli::field;
use crate::error::Result;
use crate::packages;
use crate::prompt;
use crate::selection::{SHADCN, qualified};
use serde_json::{Value, json};
use similar::{ChangeTag, TextDiff};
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
    let diff = TextDiff::configure()
        .deadline(deadline)
        .diff_slices(&before, &after);
    if Instant::now() > deadline {
        return None;
    }
    for group in diff.grouped_ops(3) {
        let first = group.first()?;
        let last = group.last()?;
        let old = first.old_range().start;
        let new = first.new_range().start;
        let removed = last.old_range().end - old;
        let added = last.new_range().end - new;
        writeln!(
            output,
            "@@ -{},{removed} +{},{added} @@",
            old + usize::from(removed != 0),
            new + usize::from(added != 0)
        )
        .ok()?;
        for op in group {
            for change in diff.iter_changes(&op) {
                let prefix = match change.tag() {
                    ChangeTag::Equal => ' ',
                    ChangeTag::Delete => '-',
                    ChangeTag::Insert => '+',
                };
                output.push(prefix);
                let text = change.value();
                output.push_str(text);
                if !text.ends_with('\n') {
                    output.push_str("\n\\ No newline at end of file\n");
                }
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

pub fn render(result: &Value) {
    super::typecheck::render(&result["typecheck"]);
    if result["command"] == "conflicts" {
        for issue in result["conflicts"].as_array().expect("conflicts") {
            println!("{}", field(&issue.to_string()));
        }
        println!("Conflicts: {}", result["total"]);
        return;
    }
    println!("Preview only. No project files will be changed.");
    if let Some(reason) = result["reason"].as_str() {
        println!(
            "{}",
            match reason {
                "no_components" => "No components tracked.",
                "no_updates" => "Everything is up to date.",
                _ => "No components selected.",
            }
        );
    }
    for c in result["components"].as_array().expect("components") {
        println!(
            "{} ({})",
            field(c["name"].as_str().unwrap_or_default()),
            field(c["source"].as_str().unwrap_or_default())
        );
        for file in c["files"]["details"].as_array().expect("files") {
            println!(
                "  {:12} {}",
                file["action"].as_str().unwrap_or_default(),
                field(file["path"].as_str().unwrap_or_default())
            );
            if let Some(diff) = file["diff"].as_str() {
                print!("{}", prompt::text(diff));
            } else if file.get("diff").is_some() {
                println!("Diff too large. Review this file separately.");
            }
        }
    }
    crate::documents::render_report(result);
    for name in ["dependencies", "devDependencies"] {
        if let Some(deps) = result["packages"][name]
            .as_array()
            .filter(|v| !v.is_empty())
        {
            println!(
                "{name}: {}",
                deps.iter()
                    .filter_map(Value::as_str)
                    .map(field)
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
    }
    if let Some(id) = result["planId"].as_str() {
        println!("Plan ID: {id}");
    }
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
