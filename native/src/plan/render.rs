//! Terminal-only presentation. File positions come from the alignment
//! used by the planner. Suggestions and diffs are never writer inputs.
use super::change::File;
use super::installation::Prepared;
use super::request::{Kind, Request};
use crate::cli::{count, field};
use crate::hash::hash;
use crate::merge::Issue;
use crate::prompt;
use crate::selection::{SHADCN, qualified};
use indexmap::IndexSet;
use serde_json::Value;
use std::collections::HashSet;

fn text(v: &Value, key: &str) -> String {
    field(v[key].as_str().unwrap_or_default())
}

fn registry(source: &str, component: &str) -> String {
    if source == SHADCN {
        return field(qualified(component).map_or("shadcn", |(name, _)| name));
    }
    format!("registry {}", &hash(source)[..12])
}

fn origins(rows: &[Value]) {
    let pending = rows.iter().filter(|row| row["changed"] == true).count();
    let plugins: HashSet<_> = rows
        .iter()
        .flat_map(|row| row["plugins"].as_array().expect("plugin uses"))
        .map(|p| p["name"].as_str())
        .collect();
    println!(
        "Checked {} · {pending} pending · {}",
        count(rows.len(), "component"),
        count(plugins.len(), "plugin")
    );
    for row in rows {
        let status = if row["changed"] == true {
            "pending"
        } else {
            "current"
        };
        let label = registry(
            row["source"].as_str().unwrap_or_default(),
            row["component"].as_str().unwrap_or_default(),
        );
        let version = row["version"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| format!("@{}", field(s)))
            .unwrap_or_default();
        println!(
            "  {status}  {}{version}  [{}, {label}]",
            text(row, "component"),
            text(row, "adapter")
        );
        for plugin in row["plugins"].as_array().expect("plugin uses") {
            let detail = match plugin["type"].as_str() {
                Some("file-transform") => format!(
                    " → {} ({})",
                    text(plugin, "path"),
                    if plugin["changed"] == true {
                        "transformed"
                    } else {
                        "no change"
                    }
                ),
                Some("resource") => {
                    let t = &plugin["target"];
                    let member = if t["pointer"].is_string() {
                        text(t, "pointer")
                    } else {
                        format!("{} {}", text(t, "selector"), text(t, "name"))
                    };
                    format!(" → {} {member}", text(t, "path"))
                }
                _ => String::new(),
            };
            println!(
                "    {} {}@{} (API v{}){detail}",
                text(plugin, "type"),
                text(plugin, "name"),
                text(plugin, "version"),
                plugin["apiVersion"]
            );
        }
    }
}

fn locations(file: &File) {
    if let Some(edits) = &file.locations {
        println!("    Compared with the verified original");
        println!("      Local      {}", edits.local);
        println!("      Registry   {}", edits.registry);
    }
}

pub fn diff(file: &File, patch: Option<&str>) {
    locations(file);
    match file.action() {
        "merge" => println!("    Proposed merge (local → merged)"),
        "conflict" => {
            println!("    Comparison only (local → registry). This file needs a decision.")
        }
        _ => {}
    }
    if let Some(patch) = patch {
        print!("{}", prompt::text(patch));
    } else {
        println!(
            "Diff too large for {}. Review separately.",
            field(&file.path)
        );
    }
}

fn summary(plan: &Prepared) -> Option<String> {
    let mut guidance = IndexSet::new();
    let (mut blocked, mut missing) = (0, 0);
    for f in plan
        .session
        .changes
        .iter()
        .filter(|c| c.changed)
        .flat_map(|c| &c.files)
        .filter(|f| f.conflict())
    {
        blocked += 1;
        missing += usize::from(f.issue == Some(Issue::MissingBase));
        guidance.insert(match f.issue {
            Some(Issue::Overlap) if plan.session.candidate.is_some()=>"This candidate is read-only. Review overlapping edits with the registry author.",
            Some(Issue::Overlap)=>"Run regpick update in a terminal to keep the local file, accept the registry file, skip the component or cancel. You can also edit the file and preview again.",
            Some(issue)=>issue.guidance(),
            None=>"Review both versions with --diff. For updates, try --merge --diff to check for independent edits.",
        });
    }
    if blocked == 0 {
        return None;
    }
    let bases = if missing > 0 {
        format!(
            " Missing verified merge bases for {}.",
            count(missing, "file")
        )
    } else {
        String::new()
    };
    Some(format!(
        "Update blocked by {}.{bases} {}",
        count(blocked, "file conflict"),
        guidance.into_iter().collect::<Vec<_>>().join(" ")
    ))
}

pub fn conflicts(result: &Value) {
    println!(
        "Initial {} review: {}",
        text(result, "operation"),
        count(
            result["total"].as_u64().unwrap_or_default() as usize,
            "conflict"
        )
    );
    for row in result["conflicts"].as_array().expect("conflicts") {
        let target = match row["kind"].as_str() {
            Some("package") => text(row, "name"),
            Some("json-property") => format!("{} {}", text(row, "path"), text(row, "pointer")),
            Some("css-variable") => format!(
                "{}{} {} {}",
                text(row, "path"),
                if row["position"].is_object() {
                    format!(":{}:{}", row["position"]["line"], row["position"]["column"])
                } else {
                    String::new()
                },
                text(row, "selector"),
                text(row, "name")
            ),
            _ => text(row, "path"),
        };
        let owners = if row["kind"] == "file" {
            text(row, "component")
        } else {
            row["owners"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(field)
                .collect::<Vec<_>>()
                .join(", ")
        };
        println!(
            "{}  {target} ({}, {owners})",
            text(row, "kind"),
            text(row, "reason")
        );
    }
    for name in result["unverifiedPackages"]
        .as_array()
        .expect("package warnings")
    {
        println!(
            "Unverified package: {}",
            field(name.as_str().unwrap_or_default())
        );
    }
    println!("Initial review only. No changes applied.");
}

pub fn preview(request: &Request<'_>, plan: &Prepared, result: &Value) {
    super::typecheck::render(&result["typecheck"]);
    if let Some(rows) = result["provenance"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    {
        origins(rows);
    }
    crate::documents::render_report(result);
    for path in &plan.session.skipped {
        println!("skip     {}", field(path));
    }
    if let Some(id) = &plan.session.candidate {
        println!("Read-only registry candidate {id}");
        for dep in &plan.session.external {
            let label = format!("External {} [{:.12}]", text(dep, "name"), text(dep, "id"));
            if dep["status"] == "retained" {
                println!("{label} kept installed. Registry revision not checked.");
            } else {
                let version = dep["version"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(|_| format!(" (version {})", field(&dep["version"].to_string())))
                    .unwrap_or_default();
                println!("{label} revision {:.12}{version}", text(dep, "revision"));
            }
        }
    }
    if let Some(reason) = result["reason"].as_str() {
        match reason {
            "no_components" => println!("No components tracked. No registry updates were checked."),
            "no_updates" => {
                let scope = &result["scope"];
                let checked = count(plan.session.changes.len(), "component");
                let n = scope["registries"].as_u64().unwrap_or_default();
                let unit = if n == 1 { "registry" } else { "registries" };
                println!(
                    "No updates found. Checked {checked} across {n} {unit}. Run regpick doctor separately to check the local project."
                );
            }
            _ => println!("No components selected."),
        }
        return;
    }
    let blocked = (request.kind == Kind::Update)
        .then(|| summary(plan))
        .flatten();
    if let Some(id) = result["planId"].as_str().filter(|_| blocked.is_none()) {
        println!("Plan ID {id}");
    }
    for warning in &plan.resolution.warnings {
        println!("{}", prompt::text(&warning.describe()));
    }
    println!("Preview only. No project files or dependencies will be changed.");
    let rows = result["components"].as_array().expect("components");
    for (change, c) in plan.session.changes.iter().filter(|c| c.changed).zip(rows) {
        let source = if request.args.has("explain") {
            registry(&change.source, &change.item.name)
        } else {
            field(&change.source)
        };
        let version = c["availableVersion"]
            .as_str()
            .or_else(|| c["currentVersion"].as_str())
            .unwrap_or(if request.args.has("explain") {
                "unknown"
            } else {
                "0.0.0"
            });
        println!(
            "{} @ {} ({source})",
            field(&change.item.name),
            field(version)
        );
        if c["portableBases"] == true {
            println!("  Save verified registry originals in .regpick/bases.");
        }
        if let Some(deps) = &change.registry_dependencies {
            let list = |v: &Value| match v.as_array() {
                Some(v) if v.is_empty() => "none".to_owned(),
                Some(v) => v
                    .iter()
                    .filter_map(Value::as_str)
                    .map(field)
                    .collect::<Vec<_>>()
                    .join(", "),
                None => "not recorded".to_owned(),
            };
            println!(
                "  registry dependencies: {} -> {}",
                list(&deps["current"]),
                list(&deps["planned"])
            );
        }
        for (f, row) in change
            .files
            .iter()
            .zip(c["files"]["details"].as_array().expect("files"))
        {
            println!("  {:10} {}", f.action(), field(&f.description()));
            if let Some(patch) = row.get("diff") {
                diff(f, patch.as_str());
            } else if f.action() == "sync" && request.report_positions() {
                locations(f);
                println!(
                    "    Your file already includes the registry edits. No source write needed."
                );
            }
            if let Some(suggestion) = row.get("suggestion") {
                println!("JSX suggestion for review only. The conflict still blocks writing.");
                println!(
                    "{}",
                    prompt::text(suggestion["openingTag"].as_str().unwrap_or_default())
                );
                println!("{}", text(suggestion, "warning"));
            }
        }
        for file in &change.detached {
            println!("  untrack    {} (keep on disk)", field(file));
        }
    }
    let packages = &plan.resolution.packages;
    for name in &packages.dependencies {
        println!("  dependency {}", field(name));
    }
    for name in &packages.dev_dependencies {
        println!("  dev        {}", field(name));
    }
    if let Some(message) = blocked {
        println!("{message}");
        if !request.args.has("check") {
            println!("Preview complete. No changes applied.");
        }
    } else if !request.args.has("check")
        && !matches!(
            result["typecheck"]["status"].as_str(),
            Some("failed" | "incomplete")
        )
    {
        println!("Done.");
    }
}
