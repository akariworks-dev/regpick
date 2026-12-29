//! Two passes over the roster. Compare shared digests only within the same
//! profile. A missing revision is evidence of retention, not equivalence.
use super::approval::Approval;
use super::model::{Bases, Counts, Doctor, Outcome, Summary, Types};
use super::revisions::Index;
use regpick_policy::{Check, Comparison, Gates, Readiness, readiness};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub struct Project {
    pub project: String,
    pub owner: String,
    pub profile: Option<String>,
    pub summary: Summary,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Blocker {
    Candidate,
    Doctor,
    Bases,
    Types,
    Plugins,
    Drift,
    Conflict,
    MissingBase,
    Dependencies,
    External,
    Approval,
    Failed,
}

// Keep the verified policy independent of Serde.
#[derive(Serialize, Deserialize)]
#[serde(remote = "Readiness", rename_all = "lowercase")]
enum Decision {
    Current,
    Ready,
    Blocked,
    Incomplete,
}

crate::json::record! {
    #[derive(Debug, Serialize)]
    pub struct Row {
        pub project: String,
        pub owner: String,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub profile: Option<String>,
        pub status: Outcome,
        #[serde(with = "Decision")]
        pub decision: Readiness,
        pub blockers: Vec<Blocker>,
        pub counts: Counts,
        pub bases: Bases,
        pub typecheck: Types,
        pub doctor: Doctor,
        pub different_plugin_ids: Vec<String>,
        pub plugin_count: Option<usize>,
    }
}

crate::json::record! {
    #[derive(Debug, Serialize, Default)]
    pub struct Report {
        pub ok: bool,
        pub candidate: String,
        pub total: usize,
        pub current: usize,
        pub ready: usize,
        pub blocked: usize,
        pub incomplete: usize,
        pub rows: Vec<Row>,
    }
}

impl Report {
    fn record(&mut self, decision: Readiness) {
        self.total += 1;
        match decision {
            Readiness::Ready => self.ready += 1,
            Readiness::Current => self.current += 1,
            Readiness::Blocked => self.blocked += 1,
            Readiness::Incomplete => self.incomplete += 1,
        }
        self.ok = self.blocked == 0 && self.incomplete == 0;
    }

    /// Check the evidence retained in the report. Raw revisions and the
    /// trusted approval document are available only during evaluation.
    pub(super) fn consistent(&self) -> bool {
        if crate::hash::parse(&self.candidate).is_none() || self.rows.len() != self.total {
            return false;
        }
        let mut totals = Self::default();
        let mut projects = HashSet::new();
        for row in &self.rows {
            if !projects.insert(&row.project) || !row.consistent() {
                return false;
            }
            totals.record(row.decision);
        }
        self.ok == totals.ok
            && self.current == totals.current
            && self.ready == totals.ready
            && self.blocked == totals.blocked
            && self.incomplete == totals.incomplete
    }
}

impl Row {
    fn consistent(&self) -> bool {
        let gates = assessment(
            self,
            self.blockers.contains(&Blocker::External),
            self.blockers.contains(&Blocker::Approval),
        );
        let mut seen = HashSet::new();
        crate::json::name(&self.project)
            && self.profile.as_deref().is_none_or(crate::json::name)
            && self.counts.consistent(self.status)
            && self.different_plugin_ids.len() <= self.plugin_count.unwrap_or_default()
            && self
                .different_plugin_ids
                .iter()
                .all(|id| seen.insert(id) && crate::hash::parse(id).is_some())
            && self.decision == readiness(gates)
            && self.blockers == blockers(self.status, gates)
    }
}

#[derive(Default)]
struct Group<'a> {
    plugins: Index<'a>,
    external: Index<'a>,
}

fn status(s: &Summary, id: &str) -> Outcome {
    s.candidate.classify(Some(id), false, 3)
}

fn assessment(row: &Row, external_problem: bool, approval_problem: bool) -> Gates {
    let comparison = match row.status {
        Outcome::Current => Comparison::Current,
        Outcome::Ready | Outcome::Merge => Comparison::Changed,
        Outcome::DependencyConflict
        | Outcome::Failed
        | Outcome::Conflict
        | Outcome::MissingBase => Comparison::Blocked,
        _ => Comparison::Unknown,
    };
    let doctor = match row.doctor {
        Doctor::Ok => Check::Pass,
        Doctor::NotChecked => Check::Unknown,
        _ => Check::Fail,
    };
    let bases = match row.bases {
        Bases::Ready => Check::Pass,
        Bases::NotReady => Check::Fail,
        Bases::NotChecked => Check::Unknown,
    };
    let types = match row.typecheck {
        Types::Failed => Check::Fail,
        Types::NoChanges if row.status == Outcome::Current => Check::Pass,
        Types::Passed
            if row.status.compared()
                && row.status != Outcome::Current
                && row.counts.writes > 0
                && row.counts.packages == 0 =>
        {
            Check::Pass
        }
        _ => Check::Unknown,
    };
    let plugins = if row.plugin_count.is_none() {
        Check::Unknown
    } else if row.different_plugin_ids.is_empty() {
        Check::Pass
    } else {
        Check::Fail
    };
    Gates {
        comparison,
        doctor,
        bases,
        types,
        plugins,
        external_problem,
        approval_problem,
    }
}

fn blockers(status: Outcome, gates: Gates) -> Vec<Blocker> {
    let mut list = Vec::new();
    match status {
        Outcome::DependencyConflict => list.push(Blocker::Dependencies),
        Outcome::Failed => list.push(Blocker::Failed),
        Outcome::Conflict => list.push(Blocker::Conflict),
        Outcome::MissingBase => list.push(Blocker::MissingBase),
        status if !status.compared() => list.push(Blocker::Candidate),
        _ => {}
    }
    if gates.doctor != Check::Pass {
        list.push(Blocker::Doctor);
    }
    if gates.bases != Check::Pass {
        list.push(Blocker::Bases);
    }
    if gates.types != Check::Pass {
        list.push(Blocker::Types);
    }
    match gates.plugins {
        Check::Unknown => list.push(Blocker::Plugins),
        Check::Fail => list.push(Blocker::Drift),
        _ => {}
    }
    if gates.external_problem {
        list.push(Blocker::External);
    }
    if gates.approval_problem {
        list.push(Blocker::Approval);
    }
    list
}

pub fn assess(projects: &[Project], id: &str, approval: Option<&Approval>) -> Report {
    let mut groups = HashMap::<_, Group>::new();
    for p in projects {
        let summary = &p.summary;
        if !status(summary, id).compared() {
            continue;
        }
        let group = groups.entry(p.profile.as_deref()).or_default();
        group.external.add(&summary.candidate.external_dependencies);
        if let Some(provenance) = &summary.provenance {
            group.plugins.add(&provenance.plugins);
        }
    }
    let mut report = Report {
        candidate: id.to_owned(),
        rows: Vec::with_capacity(projects.len()),
        ..Report::default()
    };
    for p in projects {
        let s = &p.summary;
        let status = status(s, id);
        let mut row = Row {
            project: p.project.clone(),
            owner: p.owner.clone(),
            profile: p.profile.clone(),
            status,
            decision: Readiness::Incomplete,
            blockers: Vec::new(),
            counts: s.candidate.counts.clone(),
            bases: s.bases,
            typecheck: s.typecheck,
            doctor: s.candidate.doctor.status,
            different_plugin_ids: Vec::new(),
            plugin_count: None,
        };
        let mut external_problem = false;
        if status.compared() {
            let group = &groups[&p.profile.as_deref()];
            external_problem = s
                .candidate
                .external_dependencies
                .iter()
                .any(|r| group.external.problem(r));
            if let Some(provenance) = &s.provenance {
                row.plugin_count = Some(provenance.plugins.len());
                row.different_plugin_ids = provenance
                    .plugins
                    .iter()
                    .filter(|r| group.plugins.problem(r))
                    .map(|r| r.id.clone())
                    .collect();
                row.different_plugin_ids.sort_unstable();
            }
        }
        let approval_problem = approval.is_some_and(|a| {
            let entries = status
                .compared()
                .then_some(s.candidate.external_dependencies.as_slice());
            !a.check(&p.project, p.profile.as_deref(), entries)
                .is_empty()
        });
        let gates = assessment(&row, external_problem, approval_problem);
        row.blockers = blockers(status, gates);
        row.decision = readiness(gates);
        report.record(row.decision);
        report.rows.push(row);
    }
    report
}
