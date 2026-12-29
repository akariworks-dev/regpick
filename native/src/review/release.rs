//! Evaluate v1–3 summaries. Only a trusted roster can assign profiles.
//! One pass builds revision indexes, the second reports each project's
//! findings. Counts and equality always use full, validated identities.
use super::approval::Finding;
use super::model::{Candidate, Counts, Doctor, Health, Outcome, Revision, Scope};
use super::revisions::Index;
use super::roster::Roster;
use crate::error::Result;
use regpick_policy::release_passes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize, Default)]
pub(super) struct Comparison {
    pub shared: usize,
    pub different: usize,
    pub retained: usize,
}

#[derive(Deserialize, Serialize)]
pub(super) struct External {
    pub count: usize,
    pub problems: Vec<Revision>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Row {
    pub project: String,
    pub owner: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub status: Outcome,
    pub reviewed: bool,
    pub legacy: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval: Option<Vec<Finding>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external: Option<External>,
    pub counts: Counts,
}

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<String>,
    pub require_doctor: bool,
    pub rows: Vec<Row>,
    pub passed: usize,
    pub total: usize,
    pub assessed: usize,
    pub current: usize,
    pub passed_doctor: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external: Option<Comparison>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub different_external_ids: Option<Vec<String>>,
}

impl Row {
    fn healthy(&self) -> bool {
        self.health.as_ref().is_some_and(|h| h.status == Doctor::Ok)
    }

    fn passes(&self) -> bool {
        release_passes(
            self.status == Outcome::Current,
            self.healthy(),
            self.external
                .as_ref()
                .is_some_and(|x| !x.problems.is_empty()),
            self.approval.as_ref().is_some_and(|a| !a.is_empty()),
        )
    }

    fn consistent(&self) -> bool {
        crate::json::name(&self.project)
            && self.profile.as_deref().is_none_or(crate::json::name)
            && self.reviewed
                == (self.status.compared() || self.status == Outcome::DependencyConflict)
            && (!self.legacy || self.status == Outcome::NotChecked)
            && self.counts.valid()
            && (self.status != Outcome::Current || self.counts == Counts::default())
            && self.health.as_ref().is_none_or(Health::valid)
            && self.scope.as_ref().is_none_or(|s| {
                self.reviewed && s.valid(self.counts.components, self.status == Outcome::Current)
            })
            && self.external.as_ref().is_none_or(|x| {
                self.status.compared()
                    && x.problems.len() <= x.count
                    && super::model::revisions(&x.problems, true)
            })
            && self.ok == self.passes()
    }
}

impl Report {
    fn record(&mut self, row: &Row) {
        self.total += 1;
        self.passed += usize::from(row.ok);
        self.assessed += usize::from(row.reviewed);
        self.current += usize::from(row.status == Outcome::Current);
        self.passed_doctor += usize::from(row.healthy());
        self.ok = self.total == self.passed;
    }

    pub(super) fn consistent(&self) -> bool {
        if self.rows.len() != self.total {
            return false;
        }
        let mut totals = Self::default();
        let mut projects = HashSet::new();
        for row in &self.rows {
            if !projects.insert(&row.project) || !row.consistent() {
                return false;
            }
            totals.record(row);
        }
        self.ok == totals.ok
            && self.passed == totals.passed
            && self.assessed == totals.assessed
            && self.current == totals.current
            && self.passed_doctor == totals.passed_doctor
    }
}

fn entries(summary: &Candidate, status: Outcome) -> Option<&[Revision]> {
    (summary.version == 3 && status.compared()).then_some(&summary.external_dependencies)
}

pub(super) fn evaluate(
    rows: Vec<Value>,
    candidate: Option<String>,
    options: Value,
) -> Result<Report> {
    let roster = Roster::parse(rows, candidate, options, false)?;
    let minimum = if roster.external { 3 } else { 2 };
    let mut groups = HashMap::<_, Index>::new();
    let mut outcomes = Vec::with_capacity(roster.projects.len());
    for project in &roster.projects {
        let c = &project.summary.candidate;
        let status = c.classify(roster.candidate.as_deref(), roster.ambiguous, minimum);
        if let Some(entries) = entries(c, status) {
            groups
                .entry(project.profile.as_deref())
                .or_default()
                .add(entries);
        }
        outcomes.push(status);
    }
    let mut report = Report {
        candidate: roster.candidate,
        require_doctor: true,
        rows: Vec::with_capacity(roster.projects.len()),
        ..Report::default()
    };
    if roster.external {
        let mut comparison = Comparison::default();
        let mut ids = HashSet::new();
        for group in groups.values() {
            comparison.shared += group.shared;
            comparison.retained += group.retained;
            for id in group.different() {
                comparison.different += 1;
                ids.insert(id);
            }
        }
        let mut different = ids.into_iter().map(String::from).collect::<Vec<_>>();
        different.sort_unstable();
        report.external = Some(comparison);
        report.different_external_ids = Some(different);
    }
    for (p, status) in roster.projects.iter().zip(outcomes) {
        let c = &p.summary.candidate;
        let reviewed = status.compared() || status == Outcome::DependencyConflict;
        let legacy = c.version < minimum && c.outcome.compared() && status == Outcome::NotChecked;
        let health = (c.version >= 2).then(|| c.doctor.clone());
        let scope = if reviewed { c.scope.clone() } else { None };
        let entries = entries(c, status);
        let external = entries.map(|entries| {
            let index = &groups[&p.profile.as_deref()];
            let problems = entries
                .iter()
                .filter(|r| index.problem(r))
                .cloned()
                .collect();
            External {
                count: entries.len(),
                problems,
            }
        });
        let approval = roster
            .approval
            .as_ref()
            .map(|approval| approval.check(&p.project, p.profile.as_deref(), entries));
        let mut row = Row {
            project: p.project.clone(),
            owner: p.owner.clone(),
            profile: p.profile.clone(),
            status,
            reviewed,
            legacy,
            health,
            scope,
            ok: false,
            approval,
            external,
            counts: c.counts.clone(),
        };
        row.ok = row.passes();
        report.record(&row);
        report.rows.push(row);
    }
    Ok(report)
}

pub fn evaluate_release(
    rows: Vec<Value>,
    candidate: Option<String>,
    options: Value,
) -> Result<Value> {
    Ok(serde_json::json!(evaluate(rows, candidate, options)?))
}
