//! Evaluate v1–3 summaries. Only a trusted roster can assign profiles.
//! One pass builds revision indexes, the second reports each project's
//! findings. Counts and equality always use full, validated identities.
use super::approval::Finding;
use super::model::{Candidate, Counts, Doctor, Health, Outcome, Revision, Scope};
use super::revisions::Index;
use super::roster::{ReleasePolicy, ReviewProject, Roster};
use crate::error::Result;
use regpick_policy::release_passes;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Deserialize, Serialize, Default)]
pub struct Comparison {
    pub shared: usize,
    pub different: usize,
    pub retained: usize,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct External {
    pub count: usize,
    pub problems: Vec<Revision>,
}

crate::json::record! {
    #[derive(Debug, Serialize)]
    pub struct Row {
        pub project: String,
        pub owner: String,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub profile: Option<String>,
        pub status: Outcome,
        pub reviewed: bool,
        pub legacy: bool,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub health: Option<Health>,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub scope: Option<Scope>,
        pub ok: bool,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub approval: Option<Vec<Finding>>,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub external: Option<External>,
        pub counts: Counts,
    }
}

crate::json::record! {
    #[derive(Debug, Serialize, Default)]
    pub struct Report {
        pub ok: bool,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub candidate: Option<String>,
        pub rows: Vec<Row>,
        pub passed: usize,
        pub total: usize,
        pub assessed: usize,
        pub current: usize,
        pub passed_doctor: usize,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub external: Option<Comparison>,
        #[serde(default, deserialize_with = "crate::json::present", skip_serializing_if = "Option::is_none")]
        pub different_external_ids: Option<Vec<String>>,
    }
}

impl Comparison {
    fn collect<'a>(groups: impl Iterator<Item = &'a Index<'a>>) -> (Self, HashSet<&'a str>) {
        let mut comparison = Self::default();
        let mut ids = HashSet::new();
        for group in groups {
            comparison.shared += group.shared;
            comparison.retained += group.retained;
            for id in group.different() {
                comparison.different += 1;
                ids.insert(id);
            }
        }
        (comparison, ids)
    }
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

    fn consistent(&self, external: bool) -> bool {
        crate::json::name(&self.project)
            && self.profile.as_deref().is_none_or(crate::json::name)
            && self.reviewed
                == (self.status.compared() || self.status == Outcome::DependencyConflict)
            && (!self.legacy || self.status == Outcome::NotChecked)
            && self.counts.consistent(self.status)
            && (!self.status.compared() || self.health.is_some())
            && self.health.as_ref().is_none_or(Health::valid)
            && self.scope.as_ref().is_none_or(|s| {
                self.reviewed && s.valid(self.counts.components, self.status == Outcome::Current)
            })
            && self.external.is_some() == (external && self.status.compared())
            && self.external.as_ref().is_none_or(|x| {
                let retained = x.problems.iter().filter(|r| r.revision.is_none()).count();
                x.problems.len() <= x.count
                    && self
                        .scope
                        .as_ref()
                        .is_some_and(|s| s.supports_revisions(x.count - retained))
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
        let approved = self.rows.first().is_some_and(|row| row.approval.is_some());
        if self.rows.len() != self.total
            || (approved && self.candidate.is_none())
            || (self.candidate.is_some() && self.external.is_none())
        {
            return false;
        }
        let mut totals = Self::default();
        let mut projects = HashSet::new();
        for row in &self.rows {
            if !projects.insert(&row.project)
                || row.approval.is_some() != approved
                || !row.consistent(self.external.is_some())
            {
                return false;
            }
            totals.record(row);
        }
        self.ok == totals.ok
            && self.passed == totals.passed
            && self.assessed == totals.assessed
            && self.current == totals.current
            && self.passed_doctor == totals.passed_doctor
            && self.revisions_consistent()
    }

    fn revisions_consistent(&self) -> bool {
        let Some(expected) = &self.external else {
            return self.different_external_ids.is_none();
        };
        // All retained and divergent entries survive redaction. Matching IDs
        // are omitted, so only bound their possible overlap within a profile.
        #[derive(Default)]
        struct Profile<'a> {
            problems: Index<'a>,
            omitted: u128,
            largest: u128,
        }
        let mut groups = HashMap::<_, Profile>::new();
        for row in &self.rows {
            let Some(entries) = &row.external else {
                continue;
            };
            if self.candidate.is_none() {
                return false;
            }
            let profile = groups.entry(row.profile.as_deref()).or_default();
            profile.problems.add(&entries.problems);
            let omitted = (entries.count - entries.problems.len()) as u128;
            profile.omitted += omitted;
            profile.largest = profile.largest.max(omitted);
        }
        let (actual, ids) = Comparison::collect(groups.values().map(|g| &g.problems));
        let possible: u128 = groups
            .values()
            .map(|g| (g.omitted / 2).min(g.omitted - g.largest))
            .sum();
        groups.values().all(|g| g.problems.only_problems())
            && expected.different == actual.different
            && expected.retained == actual.retained
            && expected.shared >= actual.different
            && (expected.shared - actual.different) as u128 <= possible
            && self.different_external_ids.as_ref().is_some_and(|listed| {
                listed.len() == ids.len()
                    && listed.is_sorted_by(|a, b| a < b)
                    && listed.iter().all(|id| ids.contains(id.as_str()))
            })
    }
}

fn entries(summary: &Candidate, status: Outcome) -> Option<&[Revision]> {
    (summary.version == 3 && status.compared()).then_some(&summary.external_dependencies)
}

/// Evaluate v1–3 summaries against the expected roster and release policy.
pub fn evaluate_release(rows: Vec<ReviewProject>, policy: ReleasePolicy) -> Result<Report> {
    let roster = Roster::release(rows, policy)?;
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
        rows: Vec::with_capacity(roster.projects.len()),
        ..Report::default()
    };
    if roster.external {
        let (comparison, ids) = Comparison::collect(groups.values());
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
