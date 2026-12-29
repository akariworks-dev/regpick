use crate::cli::field;
use crate::output;
use crate::prompt;
use serde_json::Value;
pub fn render(result: &Value) {
    super::documents::render_report(result);
    output::line!(
        "Comparing against {}.",
        result["commit"].as_str().unwrap_or("working files")
    );
    for c in result["components"].as_array().expect("tracking result") {
        output::line!(
            "{} {} ({})",
            c["action"].as_str().unwrap_or_default(),
            field(c["name"].as_str().unwrap_or_default()),
            field(c["source"].as_str().unwrap_or_default())
        );
        for file in c["files"].as_array().expect("files") {
            output::line!(
                "  {:16} {} ({} locally)",
                file["evidence"].as_str().unwrap_or_default(),
                field(file["path"].as_str().unwrap_or_default()),
                file["local"].as_str().unwrap_or_default()
            );
            match file["evidence"].as_str() {
                Some("not_in_commit") => {
                    output::line!("  Choose a --from commit that contains this path.")
                }
                Some("missing") => {
                    output::line!("  Restore the missing working file before tracking.")
                }
                Some("mismatch") if c["existingBases"].is_object() => {
                    output::line!("  Review the existing installation with regpick update --diff.")
                }
                Some("mismatch") if result["commit"].is_string() => {
                    output::line!("  Check the registry version and aliases used at installation.")
                }
                Some("mismatch") => output::line!(
                    "  Use --from <install-commit> to verify the original before local edits."
                ),
                _ => {}
            }
            if file["needsInstallationCommit"] == true {
                output::line!(
                    "  This file retains \"use client\" with rsc disabled. Verify it with --from <install-commit>."
                );
            } else if file["shadcnTransform"]["useClient"] == "keep" {
                output::line!("  Keep the original \"use client\" directive on updates.");
            }
            if let Some(diff) = file.get("diff") {
                output::line!(
                    "{}",
                    prompt::text(
                        diff.as_str()
                            .unwrap_or("Diff too large. Review this file separately.")
                    )
                );
            }
        }
        if c["files"].as_array().is_some_and(Vec::is_empty) {
            output::line!("No files to verify for this item.");
        }
        if c["blockReason"] == "paths_changed" {
            output::line!(
                "The lock contains skipped or removed paths. Review them with update --diff."
            );
        }
        if let Some(bases) = c.get("existingBases") {
            super::inspect::bases(bases);
            let name = c["name"].as_str().unwrap_or_default();
            let selection = if regpick_core::commands::identifier(name)
                || regpick_core::commands::qualified(name).is_some()
            {
                format!(" {name}")
            } else {
                String::new()
            };
            let storage = bases["storage"].as_str().unwrap_or("private");
            output::line!(
                "Existing {storage} bases verified for {}/{} files. Track leaves them unchanged.",
                bases["verified"],
                bases["total"]
            );
            if bases["unreadable"] != 0 {
                output::line!(
                    "Some bases could not be read. Check the cache or restore the original portable files."
                );
            }
            if storage == "private" && result["bases"] == "portable" {
                output::line!(
                    "To share these bases, preview regpick update{selection} --portable --diff. Review any upstream changes too."
                );
            } else if bases["verified"] != bases["total"] && bases["unreadable"] == 0 {
                let save = if storage == "portable" {
                    "--portable"
                } else {
                    "--save-base"
                };
                output::line!(
                    "Missing merge bases. Review regpick update{selection} {save} --diff."
                );
            }
        }
        let packages = ["dependencies", "devDependencies"]
            .into_iter()
            .flat_map(|key| c[key].as_array().into_iter().flatten())
            .filter_map(Value::as_str)
            .map(field)
            .collect::<Vec<_>>();
        if !packages.is_empty() {
            output::line!("  No package installation for {}", packages.join(", "));
        }
    }
    if result["status"] == "ready" {
        output::line!(
            "Track saves lock records and {} merge bases only for new components. Existing code and package declarations stay unchanged.",
            result["bases"].as_str().unwrap_or_default()
        );
    } else if result["status"] == "unverified" {
        if result["commit"].is_string() {
            output::line!(
                "No files will be tracked. Check the installation commit, paths and matching registry version."
            );
        } else {
            output::line!(
                "No files will be tracked. Review track --diff and use --from <install-commit> for edited files."
            );
        }
    }
}
