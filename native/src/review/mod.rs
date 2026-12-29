//! Evaluate release evidence supplied by a trusted roster. Collection from
//! local checkouts is available through [crate::commands::review]. Pure
//! summaries and evaluators do not open projects or run extensions.
mod approval;
mod assess;
mod checkout;
mod collection;
mod compiler;
mod evidence;
mod inspection;
mod markdown;
mod model;
mod provenance;
mod release;
mod revisions;
mod roster;
mod schema;
mod table;
pub use approval::{Approval as RevisionApproval, Finding as RevisionFinding};
pub use assess::{Blocker as ReadinessBlocker, Report as ReadinessEvaluation, Row as ReadinessRow};
pub use evidence::{
    ProjectSummary, UpdateSummary, review_provenance, summarize_candidate, summarize_project,
    summarize_provenance, summarize_readiness, summarize_update,
};
pub use model::{
    Bases as BaseStatus, Candidate as CandidateSummary, Counts, Doctor as DoctorStatus, Health,
    Outcome, Provenance as ProvenanceSummary, Revision, Scope, Summary as ReadinessSummary,
    Types as TypecheckStatus,
};
pub use provenance::{PluginComparison, compare_plugin_versions, plugin_id};
pub use regpick_policy::Readiness as ReadinessDecision;
pub use release::{
    Comparison as RevisionComparison, External as RevisionProblems, Report as ReleaseReport,
    Row as ReleaseRow, evaluate_release,
};
pub use roster::{ReleasePolicy, ReviewProject};

use crate::error::{Error, Result};
pub(crate) use collection::run;
use std::num::NonZeroUsize;

/// Evaluate v4 artifacts from an explicit trusted roster. Report data
/// cannot grant permission to apply a plan.
pub fn evaluate_readiness(
    rows: Vec<ReviewProject>,
    candidate: impl Into<String>,
    approval: Option<RevisionApproval>,
) -> Result<ReadinessEvaluation> {
    let id = candidate.into();
    let roster = roster::Roster::readiness(rows, id, approval)?;
    let id = roster.candidate.as_deref().expect("required for readiness");
    Ok(assess::assess(
        &roster.projects,
        id,
        roster.approval.as_ref(),
    ))
}

impl ReadinessEvaluation {
    /// Check the stored evidence before rendering it. A row limit affects
    /// presentation only. Blocked and incomplete projects appear first.
    pub fn markdown(&self, max_rows: Option<NonZeroUsize>) -> Result<String> {
        if !self.consistent() {
            return Err(Error::validation("Invalid readiness report."));
        }
        Ok(markdown::render(self, max_rows.map(NonZeroUsize::get)))
    }
}
