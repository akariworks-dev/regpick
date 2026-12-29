use crate::cli::field;
use crate::output;
use regpick_core::interaction::PackageIssue;
use serde_json::{Value, json};
pub(crate) fn missing_dependency(name: &str, component: &str) -> String {
    let dep = if name.trim().is_empty() {
        json!(name).to_string()
    } else {
        field(name)
    };
    format!(
        "Missing registry dependency: {dep} (required by {})",
        field(component)
    )
}

fn describe(issue: &Value) -> String {
    let value = |k: &str| issue[k].as_str().unwrap_or_default();
    let component = value("component");
    let file = value("file");
    let message = value("message");
    match value("code") {
        "schema_violation" => format!("{} {message}", value("path")),
        "invalid_name" => format!(
            "Missing component name or title at items[{}].",
            issue["index"]
        ),
        "missing_registry_dependency" => missing_dependency(value("dependency"), component),
        "dependency_conflict" => PackageIssue::description(issue),
        "invalid_package" => format!(
            "Invalid dependency specification in {component}: {}",
            issue["spec"]
        ),
        "unreadable_file" => format!("Cannot read {file} for {component}: {message}"),
        "dependency_cycle" | "invalid_target" => message.into(),
        _ if issue["affected"].is_array() => {
            let mut out = component.to_owned();
            if !file.is_empty() {
                out.push_str(&format!(" ({file})"));
            }
            out.push_str(": ");
            if issue["specifier"].is_string() {
                out.push_str(&format!("Import {}. ", issue["specifier"]));
            }
            out.push_str(message);
            let others = issue["affected"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|s| *s != component)
                .collect::<Vec<_>>();
            if !others.is_empty() {
                out.push_str(&format!(" Also affects {}.", others.join(", ")));
            }
            out
        }
        _ => issue.to_string(),
    }
}

pub fn render_build(build: &Value, packed: bool) {
    if !build.is_object() {
        return;
    }
    let checked = build["checked"].as_u64().unwrap_or_default();
    let total = build["total"].as_u64().unwrap_or_default();
    if checked < total {
        output::line!("Selected {checked} of {total} registry items including dependencies.");
    }
    if !packed {
        let passed = checked.saturating_sub(build["blocked"].as_array().map_or(0, Vec::len) as u64);
        output::line!(
            "Standalone checks for {}: {passed} of {checked} passed in the default src/ layout.",
            field(build["registry"].as_str().unwrap_or_default())
        );
    }
    let external = build["externalDependencies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(field)
        .collect::<Vec<_>>();
    if !external.is_empty() {
        let label = if packed {
            "are not included"
        } else {
            "not checked"
        };
        output::line!("External dependencies {label}: {}", external.join(", "));
    }
    if !packed {
        for import in build["externalImports"].as_array().into_iter().flatten() {
            output::line!(
                "Check external import {} in {} in a consumer.",
                field(&import["specifier"].to_string()),
                field(import["file"].as_str().unwrap_or_default())
            );
        }
    }
    if let Some(id) = build["candidateId"].as_str() {
        output::line!("Candidate SHA-256: {id}");
    }
}

pub fn render(result: &Value) {
    let count = |key: &str, noun: &str| {
        let n = result[key].as_u64().unwrap_or_default();
        format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
    };
    output::line!(
        "Checked {} ({}, {})",
        field(result["source"].as_str().unwrap_or_default()),
        count("componentCount", "component"),
        count("fileCount", "file")
    );
    let issues = result["issues"].as_array().expect("validation issues");
    for issue in issues {
        output::line!("{}", crate::prompt::label(&describe(issue)));
    }
    if result["build"].is_object() {
        render_build(&result["build"], false);
    } else if let Some(schema) = result["schema"].as_str() {
        output::line!(
            "Checked the shadcn {schema} JSON Schema only. No includes, dependencies or install targets were resolved."
        );
        if issues.is_empty() {
            output::line!("Schema check passed.");
        }
    } else if issues.is_empty() {
        output::line!("Registry checks passed.");
    }
}
