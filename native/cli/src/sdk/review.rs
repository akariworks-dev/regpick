//! Pure synchronous review calls have no project context, host or write
//! authority. EOF completes one message, unlike the cancellable project pipe.
use crate::error::{Error, Result};
use regpick_core::review;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::num::NonZeroUsize;
use std::process::ExitCode;

pub const CHANNEL: &str = "--regpick-review-v1";

// Decode the trusted labels directly. ReviewProject leaves its optional
// observation as JSON so invalid evidence still retains its roster row.
type Roster = Vec<review::ReviewProject>;

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    RenderMarkdown { report: Value },
    ReviewTable { roster: Roster, policy: Value },
    EvaluateRelease { roster: Roster, policy: Value },
    EvaluateReadiness { roster: Roster, policy: Value },
    RenderReadinessMarkdown { report: Value, options: Value },
    SummarizeUpdate { input: Value },
    SummarizeProject { input: Value, doctor: Value },
    SummarizeCandidate { input: Value, doctor: Value },
    SummarizeReadiness { input: Value, doctor: Value },
    SummarizeProvenance { input: Value },
    ReviewProvenance { input: Value },
    PluginId { name: String },
    ComparePluginVersions { reports: Vec<Value> },
}

// Keep the checked types until the final write. Materializing a second
// JSON tree here would copy every row, label and finding in the report.
#[derive(Serialize)]
#[serde(untagged)]
enum Output {
    Release(review::ReleaseReport),
    Readiness(review::ReadinessEvaluation),
    Text(String),
    Table(Value),
    Update(review::UpdateSummary),
    Project(review::ProjectSummary),
    Candidate(review::CandidateSummary),
    Summary(review::ReadinessSummary),
    Provenance(Option<review::ProvenanceSummary>),
    Origins(Option<Value>),
    Plugins(review::PluginComparison),
}

fn invalid_options() -> Error {
    Error::validation("Invalid review options.")
}

fn options(raw: Value, allowed: &[&str]) -> Result<Map<String, Value>> {
    match raw {
        Value::Object(map) if map.keys().all(|key| allowed.contains(&key.as_str())) => Ok(map),
        Value::Object(_) => Err(Error::validation(format!(
            "Invalid review options. Expected only {}.",
            allowed.join(", ")
        ))),
        _ => Err(invalid_options()),
    }
}

fn approval(mut options: Map<String, Value>) -> Result<Option<review::RevisionApproval>> {
    options
        .remove("approval")
        .map(review::RevisionApproval::parse)
        .transpose()
}

fn candidate(options: &mut Map<String, Value>) -> Result<Option<String>> {
    match options.remove("candidate") {
        None => Ok(None),
        Some(Value::String(id)) => Ok(Some(id)),
        _ => Err(Error::validation("Invalid expected candidate SHA-256.")),
    }
}

fn release(roster: Roster, raw: Value) -> Result<review::ReleaseReport> {
    let mut options = options(raw, &["approval", "requireExternalRevisions", "candidate"])?;
    let policy = review::ReleasePolicy {
        candidate: candidate(&mut options)?,
        require_external_revisions: match options.remove("requireExternalRevisions") {
            Some(Value::Bool(flag)) => flag,
            None => false,
            _ => return Err(invalid_options()),
        },
        approval: approval(options)?,
    };
    review::evaluate_release(roster, policy)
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

fn execute(request: Request) -> Result<Output> {
    use Request::*;
    Ok(match request {
        EvaluateRelease { roster, policy } => Output::Release(release(roster, policy)?),
        RenderMarkdown { report } => Output::Text(
            serde_json::from_value::<review::ReleaseReport>(report)
                .map_err(|_| Error::validation("Invalid release report."))?
                .markdown()?,
        ),
        ReviewTable { roster, policy } => Output::Table(table(release(roster, policy)?)?),
        EvaluateReadiness { roster, policy } => {
            let mut options = options(policy, &["candidate", "approval"])?;
            let policy = review::ReadinessPolicy {
                candidate: candidate(&mut options)?
                    .ok_or_else(|| Error::validation("Expected a candidate SHA-256."))?,
                approval: approval(options)?,
            };
            Output::Readiness(review::evaluate_readiness(roster, policy)?)
        }
        RenderReadinessMarkdown { report, options } => {
            let limit = limit(options)?;
            Output::Text(
                serde_json::from_value::<review::ReadinessEvaluation>(report)
                    .map_err(|_| Error::validation("Invalid readiness report."))?
                    .markdown(limit)?,
            )
        }
        SummarizeUpdate { input } => Output::Update(review::summarize_update(&input)),
        SummarizeProject { input, doctor } => {
            Output::Project(review::summarize_project(&input, &doctor))
        }
        SummarizeCandidate { input, doctor } => {
            Output::Candidate(review::summarize_candidate(&input, &doctor))
        }
        SummarizeReadiness { input, doctor } => {
            Output::Summary(review::summarize_readiness(&input, &doctor))
        }
        SummarizeProvenance { input } => Output::Provenance(review::summarize_provenance(&input)),
        ReviewProvenance { input } => Output::Origins(review::review_provenance(&input)),
        PluginId { name } => Output::Text(review::plugin_id(&name)),
        ComparePluginVersions { reports } => {
            Output::Plugins(review::compare_plugin_versions(reports))
        }
    })
}

pub fn run() -> ExitCode {
    super::pure(execute)
}
