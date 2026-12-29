use crate::cli::field;
use crate::output;
use serde_json::Value;
pub fn render(result: &Value) {
    match result["status"].as_str() {
        Some("no_changes") => output::line!(
            "TypeScript check skipped. No changes proposed. Run your project's type check for local edits."
        ),
        Some(status @ ("passed" | "failed")) => {
            output::line!(
                "TypeScript check {status}. Proposed files checked in memory: {}. Diagnostics: {}.",
                result["checkedFiles"],
                result["diagnosticCount"]
            );
            for d in result["diagnostics"].as_array().into_iter().flatten() {
                if let Some(path) = d["file"].as_str() {
                    output::text(format_args!(
                        "{}:{}:{} ",
                        field(path),
                        d["line"],
                        d["column"]
                    ));
                }
                output::line!("TS{}", d["code"]);
            }
        }
        _ => {}
    }
}
