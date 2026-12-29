//! Pure synchronous review calls have no project context, host or write
//! authority. EOF completes one message, unlike the cancellable project pipe.
use crate::error::{Error, Result};
use crate::output;
use regpick_core::review;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, IsTerminal};
use std::process::ExitCode;

pub const CHANNEL: &str = "--regpick-review-v1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    version: u8,
    request: Request,
}

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    SummarizeUpdate { input: Value },
    SummarizeProject { input: Value, doctor: Value },
    SummarizeCandidate { input: Value, doctor: Value },
    SummarizeReadiness { input: Value, doctor: Value },
    SummarizeProvenance { input: Value },
    ReviewProvenance { input: Value },
    PluginId { name: String },
    ComparePluginVersions { reports: Vec<Value> },
}

fn execute() -> Result<Value> {
    let invalid = || Error::validation("Expected a complete v1 review request on a pipe.");
    if io::stdin().is_terminal() {
        return Err(invalid());
    }
    let envelope: Envelope = serde_json::from_reader(io::stdin().lock()).map_err(|_| invalid())?;
    if envelope.version != 1 {
        return Err(invalid());
    }
    use Request::*;
    Ok(match envelope.request {
        SummarizeUpdate { input } => review::summarize_update(&input),
        SummarizeProject { input, doctor } => review::summarize_project(&input, &doctor),
        SummarizeCandidate { input, doctor } => review::summarize_candidate(&input, &doctor),
        SummarizeReadiness { input, doctor } => review::summarize_readiness(&input, &doctor),
        SummarizeProvenance { input } => review::summarize_provenance(&input).unwrap_or_default(),
        ReviewProvenance { input } => review::review_provenance(&input).unwrap_or_default(),
        PluginId { name } => review::plugin_id(&name).into(),
        ComparePluginVersions { reports } => review::compare_plugin_versions(reports),
    })
}

pub fn run() -> ExitCode {
    let reply = match execute() {
        Ok(value) => json!({"version":1,"value":value}),
        Err(error) => json!({"version":1,"error":error}),
    };
    output::json(&reply);
    output::finish(ExitCode::SUCCESS)
}
