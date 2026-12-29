//! Pure synchronous review calls have no project context, host or write
//! authority. EOF completes one message, unlike the cancellable project pipe.
use crate::error::{Error, Result};
use regpick_core::review;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::num::NonZeroUsize;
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

fn projects(rows: Vec<Value>) -> Result<Vec<review::ReviewProject>> {
    rows.into_iter()
        .map(|row| {
            serde_json::from_value(row).map_err(|_| {
                Error::validation("Invalid project, owner or profile in review roster.")
            })
        })
        .collect()
}

fn invalid_options() -> Error {
    Error::validation("Invalid review options.")
}

fn options(raw: Value, allowed: &[&str]) -> Result<Map<String, Value>> {
    match raw {
        Value::Object(map) if map.keys().all(|key| allowed.contains(&key.as_str())) => Ok(map),
        _ => Err(invalid_options()),
    }
}

fn approval(mut options: Map<String, Value>) -> Result<Option<review::RevisionApproval>> {
    options
        .remove("approval")
        .map(review::RevisionApproval::parse)
        .transpose()
}

fn release(roster: Vec<Value>, candidate: Value, raw: Value) -> Result<review::ReleaseReport> {
    let candidate = expected(candidate)?;
    let options = options(
        raw,
        &["approval", "requireExternalRevisions", "requireDoctor"],
    )?;
    let flag = |name| match options.get(name) {
        Some(value) => value.as_bool().ok_or_else(invalid_options),
        None => Ok(false),
    };
    // This compatibility flag cannot turn off the required doctor check.
    flag("requireDoctor")?;
    let policy = review::ReleasePolicy {
        candidate,
        require_external_revisions: flag("requireExternalRevisions")?,
        approval: approval(options)?,
    };
    review::evaluate_release(projects(roster)?, policy)
}

fn table(report: review::ReleaseReport) -> Result<Value> {
    let mut result = json!({
        "ok": report.ok, "assessed": report.assessed, "current": report.current,
        "passedDoctor": report.passed_doctor, "total": report.total, "markdown": report.markdown()?,
    });
    if let Some(external) = report.external {
        result["external"] = json!(external);
        result["differentExternalIds"] = json!(report.different_external_ids);
    }
    Ok(result)
}

fn limit(raw: Value) -> Result<Option<NonZeroUsize>> {
    options(raw, &["maxRows"])?
        .get("maxRows")
        .map(|value| {
            value
                .as_u64()
                .filter(|n| *n < (1 << 53))
                .and_then(|n| usize::try_from(n).ok())
                .and_then(NonZeroUsize::new)
                .ok_or_else(|| Error::validation("maxRows must be a positive safe integer."))
        })
        .transpose()
}

fn execute(request: Request) -> Result<Value> {
    use Request::*;
    Ok(match request {
        EvaluateRelease {
            roster,
            candidate,
            options,
        } => json!(release(roster, candidate, options)?),
        RenderMarkdown { report } => serde_json::from_value::<review::ReleaseReport>(report)
            .map_err(|_| Error::validation("Invalid release report."))?
            .markdown()?
            .into(),
        ReviewTable {
            roster,
            candidate,
            options,
        } => table(release(roster, candidate, options)?)?,
        EvaluateReadiness {
            roster,
            candidate,
            options,
        } => {
            let Value::String(id) = candidate else {
                return Err(Error::validation("Expected a candidate SHA-256."));
            };
            let policy = approval(self::options(options, &["approval"])?)?;
            json!(review::evaluate_readiness(projects(roster)?, id, policy)?)
        }
        RenderReadinessMarkdown { report, options } => {
            let limit = limit(options)?;
            serde_json::from_value::<review::ReadinessEvaluation>(report)
                .map_err(|_| Error::validation("Invalid readiness report."))?
                .markdown(limit)?
                .into()
        }
        SummarizeUpdate { input } => json!(review::summarize_update(&input)),
        SummarizeProject { input, doctor } => json!(review::summarize_project(&input, &doctor)),
        SummarizeCandidate { input, doctor } => json!(review::summarize_candidate(&input, &doctor)),
        SummarizeReadiness { input, doctor } => json!(review::summarize_readiness(&input, &doctor)),
        SummarizeProvenance { input } => json!(review::summarize_provenance(&input)),
        ReviewProvenance { input } => review::review_provenance(&input).unwrap_or_default(),
        PluginId { name } => review::plugin_id(&name).into(),
        ComparePluginVersions { reports } => json!(review::compare_plugin_versions(reports)),
    })
}

pub fn run() -> ExitCode {
    super::pure(execute)
}
