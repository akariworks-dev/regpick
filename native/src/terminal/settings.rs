use crate::cli::field;
use crate::config::settings::Settings;
use std::fmt::Write;
use std::path::PathBuf;

pub fn render(result: Settings) -> String {
    let source = |origin: Option<PathBuf>| {
        let name = origin.map_or_else(
            || "built-in defaults".to_owned(),
            |p| field(&p.to_string_lossy()),
        );
        format!("Configuration: {name}\n")
    };
    match result {
        Settings::Preview => "Preview only. No configuration written.\n".to_owned(),
        Settings::Saved => "Saved local configuration.\n".to_owned(),
        Settings::Value { origin, value } => format!(
            "{}{}\n",
            source(origin),
            serde_json::to_string_pretty(&value).expect("configuration")
        ),
        Settings::Aliases { origin, entries } => {
            let mut output = source(origin);
            if entries.is_empty() {
                output
                    .push_str("No registry aliases. Try regpick registry add ui ./registry.json\n");
            }
            for (alias, url) in entries {
                writeln!(output, "{} → {}", field(&alias), field(&url)).unwrap();
            }
            output
        }
    }
}
