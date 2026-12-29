//! Terminal-only presentation. File positions come from the alignment
//! used by the planner. Suggestions and diffs are never writer inputs.
use crate::cli::{count, field};
use crate::output;
use crate::prompt;
use indexmap::IndexSet;
use regpick_core::commands::{SHADCN, qualified};
use regpick_core::hash;
use regpick_core::interaction::File;
use regpick_core::interaction::MergeIssue as Issue;
use regpick_core::interaction::Prepared;
use regpick_core::interaction::{Kind, Request};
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
    output::line!(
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
        output::line!(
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
            output::line!(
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
        output::line!("    Compared with the verified original");
        output::line!(
            "      Local      {}",
            super::merge::describe(edits.local.as_deref())
        );
        output::line!(
            "      Registry   {}",
            super::merge::describe(edits.incoming.as_deref())
        );
    }
}

pub fn diff(file: &File, patch: Option<&str>) {
    locations(file);
    match file.action() {
        "merge" => output::line!("    Proposed merge (local → merged)"),
        "conflict" => {
            output::line!("    Comparison only (local → registry). This file needs a decision.");
            if file.has_overlap()
                && let Some(sites) = &file.locations
            {
                output::line!("{}", super::merge::explain(sites.review.as_ref()));
            }
        }
        _ => {}
    }
    if let Some(patch) = patch {
        output::text(format_args!("{}", prompt::text(patch)));
    } else {
        output::line!(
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
            Some(Issue::Text(regpick_core::interaction::Conflict::Overlap)) if plan.session.candidate.is_some()=>"This candidate is read-only. Review these edits with the registry author.",
            Some(Issue::Text(regpick_core::interaction::Conflict::Overlap))=>"Run regpick update in a terminal to keep the local file, accept the registry file, skip the component or cancel. You can also edit the file and preview again.",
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
    output::line!(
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
        output::line!(
            "{}  {target} ({}, {owners})",
            text(row, "kind"),
            text(row, "reason")
        );
    }
    for name in result["unverifiedPackages"]
        .as_array()
        .expect("package warnings")
    {
        output::line!(
            "Unverified package: {}",
            field(name.as_str().unwrap_or_default())
        );
    }
    output::line!("Initial review only. No changes applied.");
}

pub fn preview(request: &Request<'_>, plan: &Prepared, result: &Value) {
    super::typecheck::render(&result["typecheck"]);
    if let Some(rows) = result["provenance"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    {
        origins(rows);
    }
    super::documents::render_report(result);
    for path in &plan.session.skipped {
        output::line!("skip     {}", field(path));
    }
    if let Some(id) = &plan.session.candidate {
        output::line!("Read-only registry candidate {id}");
        for dep in &plan.session.external {
            let label = format!("External {} [{:.12}]", text(dep, "name"), text(dep, "id"));
            if dep["status"] == "retained" {
                output::line!("{label} kept installed. Registry revision not checked.");
            } else {
                let version = dep["version"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(|_| format!(" (version {})", field(&dep["version"].to_string())))
                    .unwrap_or_default();
                output::line!("{label} revision {:.12}{version}", text(dep, "revision"));
            }
        }
    }
    if let Some(reason) = result["reason"].as_str() {
        match reason {
            "no_components" => {
                output::line!("No components tracked. No registry updates were checked.")
            }
            "no_updates" => {
                let scope = &result["scope"];
                let checked = count(plan.session.changes.len(), "component");
                let n = scope["registries"].as_u64().unwrap_or_default();
                let unit = if n == 1 { "registry" } else { "registries" };
                output::line!(
                    "No updates found. Checked {checked} across {n} {unit}. Run regpick doctor separately to check the local project."
                );
            }
            _ => output::line!("No components selected."),
        }
        return;
    }
    let blocked = (request.kind == Kind::Update)
        .then(|| summary(plan))
        .flatten();
    if let Some(id) = result["planId"].as_str().filter(|_| blocked.is_none()) {
        output::line!("Plan ID {id}");
    }
    for warning in &plan.resolution.warnings {
        output::line!("{}", prompt::text(&warning.describe()));
    }
    output::line!("Preview only. No project files or dependencies will be changed.");
    let rows = result["components"].as_array().expect("components");
    for (change, c) in plan.session.changes.iter().filter(|c| c.changed).zip(rows) {
        let source = if request.args.explain {
            registry(&change.source, &change.item.name)
        } else {
            field(&change.source)
        };
        let version = c["availableVersion"]
            .as_str()
            .or_else(|| c["currentVersion"].as_str())
            .unwrap_or(if request.args.explain {
                "unknown"
            } else {
                "0.0.0"
            });
        output::line!(
            "{} @ {} ({source})",
            field(&change.item.name),
            field(version)
        );
        if c["portableBases"] == true {
            output::line!("  Save verified registry originals in .regpick/bases.");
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
            output::line!(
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
            output::line!("  {:10} {}", f.action(), field(&f.description()));
            if let Some(patch) = row.get("diff") {
                diff(f, patch.as_str());
            } else if f.action() == "sync" && request.report_positions() {
                locations(f);
                output::line!(
                    "    Your file already includes the registry edits. No source write needed."
                );
            }
            if let Some(suggestion) = row.get("suggestion") {
                output::line!("JSX suggestion for review only. The conflict still blocks writing.");
                output::line!(
                    "{}",
                    prompt::text(suggestion["openingTag"].as_str().unwrap_or_default())
                );
                output::line!("{}", text(suggestion, "warning"));
            }
        }
        for file in &change.detached {
            output::line!("  untrack    {} (keep on disk)", field(file));
        }
    }
    let packages = &plan.resolution.packages;
    for name in &packages.dependencies {
        output::line!("  dependency {}", field(name));
    }
    for name in &packages.dev_dependencies {
        output::line!("  dev        {}", field(name));
    }
    if let Some(message) = blocked {
        output::line!("{message}");
        if !request.args.check {
            output::line!("Preview complete. No changes applied.");
        }
    } else if !request.args.check
        && !matches!(
            result["typecheck"]["status"].as_str(),
            Some("failed" | "incomplete")
        )
    {
        output::line!("Done.");
    }
}
