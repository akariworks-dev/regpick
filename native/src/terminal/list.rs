use crate::output;
use serde_json::Value;
pub fn render(value: &Value) {
    let components = value["components"].as_array().expect("registry list");
    output::line!(
        "Registry loaded ({})",
        crate::cli::count(components.len(), "item")
    );
    for item in components {
        output::line!(
            "- {} [{}]",
            crate::prompt::label(item["name"].as_str().unwrap_or_default()),
            crate::prompt::label(item["type"].as_str().unwrap_or_default())
        );
    }
}
