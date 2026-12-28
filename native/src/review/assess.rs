//! Two passes over the roster. Compare shared digests only within the same
//! profile. A missing revision is evidence of retention, not equivalence.
use super::model::{Bases, Counts, Doctor, Outcome, Revision, Summary, Types};
use regpick_policy::{Check, Comparison, Gates, Readiness, readiness};
use serde::Serialize;
use std::collections::HashMap;

pub struct Project {
    pub project: String,
    pub owner: String,
    pub profile: Option<String>,
    pub summary: Summary,
}

#[derive(Serialize, Clone, Copy)]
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
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row<'a> {
    pub project: &'a str,
    pub owner: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<&'a str>,
    pub status: Outcome,
    pub decision: &'static str,
    pub blockers: Vec<Blocker>,
    pub counts: &'a Counts,
    pub bases: Bases,
    pub typecheck: Types,
    pub doctor: Doctor,
    pub different_plugin_ids: Vec<&'a str>,
    pub plugin_count: Option<usize>,
}

#[derive(Serialize, Default)]
pub struct Report<'a> {
    pub ok: bool,
    pub candidate: &'a str,
    pub total: usize,
    pub current: usize,
    pub ready: usize,
    pub blocked: usize,
    pub incomplete: usize,
    pub rows: Vec<Row<'a>>,
}

#[derive(Default)]
struct Index<'a>(HashMap<&'a str, Option<&'a str>>);

impl<'a> Index<'a> {
    fn add(&mut self, entries: &'a [Revision]) {
        for r in entries {
            if let Some(revision) = r.revision.as_deref() {
                let first = self.0.entry(&r.id).or_insert(Some(revision));
                if *first != Some(revision) {
                    *first = None;
                }
            }
        }
    }

    fn problem(&self, r: &Revision) -> bool {
        r.revision.is_none() || self.0.get(r.id.as_str()).is_some_and(Option::is_none)
    }
}

#[derive(Default)]
struct Group<'a> {
    plugins: Index<'a>,
    external: Index<'a>,
}

fn status(s: &Summary, id: &str) -> Outcome {
    let c = &s.candidate;
    if c.outcome.compared() && c.candidate_id.as_deref() != Some(id) {
        Outcome::WrongCandidate
    } else {
        c.outcome
    }
}

fn assessment(row: &Row<'_>, external_problem: bool) -> Gates {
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
    list
}

pub fn assess<'a>(projects: &'a [Project], id: &'a str) -> Report<'a> {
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
        candidate: id,
        total: projects.len(),
        rows: Vec::with_capacity(projects.len()),
        ..Report::default()
    };
    for p in projects {
        let s = &p.summary;
        let status = status(s, id);
        let mut row = Row {
            project: &p.project,
            owner: &p.owner,
            profile: p.profile.as_deref(),
            status,
            decision: "incomplete",
            blockers: Vec::new(),
            counts: &s.candidate.counts,
            bases: s.bases,
            typecheck: s.typecheck,
            doctor: s.candidate.doctor.status,
            different_plugin_ids: Vec::new(),
            plugin_count: None,
        };
        let mut external_problem = false;
        if status.compared() {
            let group = &groups[&row.profile];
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
                    .map(|r| r.id.as_str())
                    .collect();
                row.different_plugin_ids.sort_unstable();
            }
        }
        let gates = assessment(&row, external_problem);
        row.blockers = blockers(status, gates);
        row.decision = match readiness(gates) {
            Readiness::Ready => {
                report.ready += 1;
                "ready"
            }
            Readiness::Current => {
                report.current += 1;
                "current"
            }
            Readiness::Blocked => {
                report.blocked += 1;
                "blocked"
            }
            Readiness::Incomplete => {
                report.incomplete += 1;
                "incomplete"
            }
        };
        report.rows.push(row);
    }
    report.ok = report.total > 0 && report.blocked == 0 && report.incomplete == 0;
    report
}
