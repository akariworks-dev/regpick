//! Only counts, status values and opaque digests cross a project boundary.
//! Never forward an artifact's unrecognized fields, including error text.
use crate::hash;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Current,
    Ready,
    Merge,
    Conflict,
    MissingBase,
    DependencyConflict,
    Untracked,
    Failed,
    #[default]
    NotChecked,
    WrongCandidate,
}

impl Outcome {
    pub fn compared(self) -> bool {
        matches!(
            self,
            Self::Current | Self::Ready | Self::Merge | Self::Conflict | Self::MissingBase
        )
    }
}

#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Doctor {
    Ok,
    IssuesFound,
    Untracked,
    Failed,
    #[default]
    NotChecked,
}
#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Bases {
    Ready,
    NotReady,
    #[default]
    NotChecked,
}
#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Types {
    Passed,
    Failed,
    Incomplete,
    NoChanges,
    #[default]
    NotChecked,
}

#[derive(Default, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub components: u64,
    pub writes: u64,
    pub merges: u64,
    pub conflicts: u64,
    pub missing_bases: u64,
    pub detached: u64,
    pub packages: u64,
    pub warnings: u64,
}

impl Counts {
    fn valid(&self) -> bool {
        [
            self.components,
            self.writes,
            self.merges,
            self.conflicts,
            self.missing_bases,
            self.detached,
            self.packages,
            self.warnings,
        ]
        .into_iter()
        .all(|n| n <= MAX_SAFE)
            && self.missing_bases <= self.conflicts
            && self.merges <= self.writes
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct Health {
    pub status: Doctor,
    pub issues: u64,
    pub warnings: u64,
}
#[derive(Debug, Deserialize)]
pub struct Scope {
    pub components: u64,
    pub registries: u64,
}

#[derive(Debug, Deserialize)]
pub struct Revision {
    pub id: String,
    #[serde(deserialize_with = "nullable")]
    pub revision: Option<String>,
}

fn nullable<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

fn revisions(entries: &[Revision], retained: bool) -> bool {
    let mut ids = HashSet::with_capacity(entries.len());
    entries.iter().all(|entry| {
        ids.insert(&entry.id)
            && hash::parse(&entry.id).is_some()
            && match &entry.revision {
                Some(value) => hash::parse(value).is_some(),
                None => retained,
            }
    })
}

#[derive(Default, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub version: u8,
    pub outcome: Outcome,
    #[serde(deserialize_with = "nullable")]
    pub candidate_id: Option<String>,
    #[serde(flatten)]
    pub counts: Counts,
    pub doctor: Health,
    pub scope: Option<Scope>,
    pub external_dependencies: Vec<Revision>,
}

impl Candidate {
    fn valid(&self) -> bool {
        let counts = &self.counts;
        if self.version != 3
            || !counts.valid()
            || self.doctor.issues > MAX_SAFE
            || self.doctor.warnings > MAX_SAFE
            || (self.doctor.status == Doctor::IssuesFound) != (self.doctor.issues > 0)
        {
            return false;
        }
        let current = self.outcome == Outcome::Current;
        if let Some(scope) = &self.scope
            && (scope.components > MAX_SAFE
                || scope.registries > scope.components
                || scope.components < counts.components
                || (scope.registries == 0 && (current || scope.components != 0)))
        {
            return false;
        }
        if !self.outcome.compared() {
            return self.candidate_id.is_none() && self.external_dependencies.is_empty();
        }
        let Some(scope) = &self.scope else {
            return false;
        };
        let Some(_) = self.candidate_id.as_deref().and_then(hash::parse) else {
            return false;
        };
        if !revisions(&self.external_dependencies, true) {
            return false;
        }
        let resolved = self
            .external_dependencies
            .iter()
            .filter(|e| e.revision.is_some())
            .count() as u64;
        if resolved >= scope.components
            || scope.registries == 0
            || scope.registries > resolved + 1
            || ((resolved == 0) != (scope.registries == 1))
        {
            return false;
        }
        if current {
            return *counts == Counts::default();
        }
        if counts.components == 0 {
            return false;
        }
        !matches!(self.outcome, Outcome::Ready | Outcome::Merge)
            || (counts.conflicts == 0
                && counts.missing_bases == 0
                && (self.outcome == Outcome::Merge) == (counts.merges > 0))
    }
}

#[derive(Debug, Deserialize)]
pub struct Provenance {
    pub version: u8,
    pub plugins: Vec<Revision>,
}

#[derive(Debug, Default, Deserialize)]
pub struct Summary {
    pub version: u8,
    pub candidate: Candidate,
    pub bases: Bases,
    pub typecheck: Types,
    #[serde(deserialize_with = "nullable")]
    pub provenance: Option<Provenance>,
}

impl Summary {
    pub fn decode(value: Value) -> Option<Self> {
        if value["candidate"].get("scope").is_some_and(Value::is_null) {
            return None;
        }
        let report: Self = serde_json::from_value(value).ok()?;
        report.checked()
    }

    pub fn checked(self) -> Option<Self> {
        (self.version == 4
            && self.candidate.valid()
            && self
                .provenance
                .as_ref()
                .is_none_or(|p| p.version == 1 && revisions(&p.plugins, false)))
        .then_some(self)
    }
}
