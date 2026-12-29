//! Pure synchronous review calls have no project context, host or write
//! authority. EOF completes one message, unlike the cancellable project pipe.
use crate::error::{Error, Result};
use regpick_core::review;
use serde::Deserialize;
use serde_json::Value;
use std::process::ExitCode;

pub const CHANNEL: &str = "--regpick-review-v1";

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    RenderMarkdown {
        report: Value,
    },
    ReviewTable {
        roster: Vec<Value>,
        candidate: Value,
        options: Value,
    },
    EvaluateRelease {
        roster: Vec<Value>,
        candidate: Value,
        options: Value,
    },
    EvaluateReadiness {
        roster: Vec<Value>,
        candidate: Value,
        options: Value,
    },
    RenderReadinessMarkdown {
        report: Value,
        options: Value,
    },
    SummarizeUpdate {
        input: Value,
    },
    SummarizeProject {
        input: Value,
        doctor: Value,
    },
    SummarizeCandidate {
        input: Value,
        doctor: Value,
    },
    SummarizeReadiness {
        input: Value,
        doctor: Value,
    },
    SummarizeProvenance {
        input: Value,
    },
    ReviewProvenance {
        input: Value,
    },
    PluginId {
        name: String,
    },
    ComparePluginVersions {
        reports: Vec<Value>,
    },
}

fn expected(candidate: Value) -> Result<Option<String>> {
    match candidate {
        Value::Null => Ok(None),
        Value::String(id) => Ok(Some(id)),
        _ => Err(Error::validation("Invalid expected candidate SHA-256.")),
    }
}

fn execute(request: Request) -> Result<Value> {
    use Request::*;
    Ok(match request {
        EvaluateRelease {
            roster,
            candidate,
            options,
        } => review::evaluate_release(roster, expected(candidate)?, options)?,
        RenderMarkdown { report } => review::render_markdown(report)?.into(),
        ReviewTable {
            roster,
            candidate,
            options,
        } => review::review_table(roster, expected(candidate)?, options)?,
        EvaluateReadiness {
            roster,
            candidate,
            options,
        } => {
            let Value::String(id) = candidate else {
                return Err(Error::validation("Expected a candidate SHA-256."));
            };
            review::evaluate_readiness(roster, id, options)?
        }
        RenderReadinessMarkdown { report, options } => {
            review::render_readiness_markdown(report, options)?.into()
        }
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
    super::pure(execute)
}
