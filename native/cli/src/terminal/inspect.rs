//! Human-readable inspection. Inline identifiers are quoted individually
//! so a project path cannot insert an extra finding or a terminal escape.
use super::validate::missing_dependency;
use crate::cli::field;
use crate::output;
use crate::prompt::label;
use regpick_core::interaction::PackageIssue as Issue;
use serde_json::Value;

fn text(v: &Value, key: &str) -> String {
    field(v[key].as_str().unwrap_or_default())
}

fn labels(v: &Value, separator: &str) -> String {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(field)
        .collect::<Vec<_>>()
        .join(separator)
}

pub fn bases(report: &Value) {
    for file in report["files"].as_array().into_iter().flatten() {
        let head = file["head"]
            .as_str()
            .map(|s| format!(" · HEAD {s}"))
            .unwrap_or_default();
        output::line!(
            "  {} · {} base {}{head}",
            text(file, "path"),
            text(report, "storage"),
            text(file, "status")
        );
        let portable = report["storage"] == "portable";
        match file["status"].as_str() {
            Some("unknown_hash") => {
                output::line!("  Recover the lock record with the verified installation hash.")
            }
            Some("unreadable") if portable => output::line!(
                "  Check .regpick/bases for redirects or corruption. Restore the verified original."
            ),
            Some("unreadable") => {
                output::line!("  Check access permissions on the private Regpick cache.")
            }
            Some("missing") if portable => output::line!(
                "  Restore the matching original in .regpick/bases from a trusted checkout."
            ),
            Some("missing") => output::line!(
                "  Recover the original cache. If the registry still matches, review regpick update --save-base --diff and then run regpick update --save-base. A newer release cannot restore a previous original."
            ),
            _ => {}
        }
    }
}

fn readiness(report: &Value, components: &[Value]) {
    output::line!(
        "Merge bases verified locally {}/{} · portable {} · matching HEAD {} · skipped {}.",
        report["verified"],
        report["total"],
        report["portable"],
        report["committed"],
        report["skipped"]
    );
    if report["ready"] == true {
        output::line!(
            "Portable bases and lockfile match Git HEAD {}.",
            text(report, "commit")
        );
        return;
    }
    output::line!("Portable merge bases are not confirmed for another checkout.");
    if !report["commit"].is_string() {
        output::line!("Check Git availability and run again in a repository with a commit.");
    }
    if report["skipped"] != 0 {
        output::line!("Review skipped paths with regpick update --diff.");
    }
    if components
        .iter()
        .any(|c| c["mergeBases"]["storage"] == "private" && c["mergeBases"]["total"] != 0)
    {
        output::line!("Review regpick update --portable --diff before sharing private originals.");
    }
    if report["commit"].is_string()
        && (report["lockfile"] != "matches"
            || report["committed"].as_u64() < report["portable"].as_u64())
    {
        output::line!(
            "Lockfile at HEAD: {}. Review regpick.lock.json and .regpick/bases together before committing.",
            text(report, "lockfile")
        );
    }
}

fn finding(issue: &Value) {
    let path = text(issue, "path");
    match issue["code"].as_str() {
        Some("path_conflict") => {
            let parent = text(issue, "blockingPath");
            match issue["reason"].as_str() {
                Some("directory") => {
                    output::line!("Expected a file at {path}, but found a directory.")
                }
                Some("parent_file") => {
                    output::line!("Cannot reach {path} because {parent} is not a directory.")
                }
                _ => output::line!(
                    "The lockfile tracks {parent} as a file, but {path} requires it as a directory."
                ),
            }
        }
        Some("pending_operation") => output::line!(
            "{path} present. Wait for any active write to finish. If it stopped early, preserve your files, the journal and temporary backups before retrying."
        ),
        Some("missing_registry_dependency") => output::line!(
            "{}",
            missing_dependency(
                issue["dependency"].as_str().unwrap_or_default(),
                issue["component"]["name"].as_str().unwrap_or_default()
            )
        ),
        Some("dependency_cycle") => output::line!(
            "Cyclic registry dependency in {}: {}",
            text(issue, "source"),
            labels(&issue["cycle"], " -> ")
        ),
        Some("missing_portable_base" | "invalid_portable_base") => output::line!(
            "Missing or invalid portable base for {path}. Check .regpick/bases in source control."
        ),
        Some("json_property_drift") => output::line!(
            "Changed JSON property {path} {} ({}).",
            text(issue, "pointer"),
            labels(&issue["owners"], ", ")
        ),
        Some("css_variable_drift") => output::line!(
            "Changed CSS variable {path} {} {} ({}).",
            text(issue, "selector"),
            text(issue, "name"),
            labels(&issue["owners"], ", ")
        ),
        Some("missing_package") => output::line!(
            "Undeclared package in package.json: {}",
            text(issue, "spec")
        ),
        Some("dependency_conflict") => output::line!("{}", label(&Issue::description(issue))),
        // Missing files, missing sources and unknown hashes are in the file list.
        _ => {}
    }
}

pub fn render(result: &Value) {
    let components = result["components"].as_array().expect("inspection");
    let doctor = result["command"] == "doctor";
    if components.is_empty() {
        output::line!("No components tracked. Existing files are outside this check.");
    }
    for record in components {
        output::line!(
            "{} @ {} ({})",
            text(record, "name"),
            field(record["version"].as_str().unwrap_or("unknown")),
            field(
                record["source"]
                    .as_str()
                    .unwrap_or("missing registry source")
            )
        );
        for file in record["files"].as_array().expect("files") {
            if !doctor || file["status"] != "clean" {
                output::line!("  {:10} {}", text(file, "status"), text(file, "path"));
            }
        }
        bases(&record["mergeBases"]);
    }
    let report = &result["mergeBases"];
    if report.is_object() {
        readiness(report, components);
    }
    let issues = result["issues"].as_array().expect("issues");
    for issue in issues {
        finding(issue);
    }
    if issues.iter().any(|i| i["code"] == "path_conflict") {
        output::line!(
            "Check the conflicting paths and back up local edits. To stop tracking a stale component, review regpick remove <name> --dry-run before confirming."
        );
    }
    if issues.iter().any(|i| i["code"] == "css_variable_drift") {
        output::line!(
            "Compare the listed CSS declarations with regpick.lock.json. --overwrite leaves local CSS intact."
        );
    }
    for warning in result["warnings"].as_array().expect("warnings") {
        output::line!("{}", label(&Issue::description(warning)));
    }
    if doctor
        && !components.is_empty()
        && issues.is_empty()
        && (!report.is_object() || report["ready"] == true)
    {
        output::line!("Project checks passed.");
    }
}
