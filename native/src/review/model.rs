//! Only counts, status values and opaque digests cross a project boundary.
//! Never forward an artifact's unrecognized fields, including error text.
use crate::hash;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const MAX_SAFE: u64 = (1 << 53) - 1;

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

#[derive(Clone, Default, Debug, Deserialize, Serialize, PartialEq, Eq)]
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
    pub(super) fn consistent(&self, status: Outcome) -> bool {
        if status == Outcome::Current {
            return self == &Self::default();
        }
        let matches = match status {
            Outcome::Ready => self.conflicts == 0 && self.merges == 0,
            Outcome::Merge => self.conflicts == 0 && self.merges > 0,
            Outcome::Conflict => self.conflicts > 0 && self.missing_bases == 0,
            Outcome::MissingBase => self.missing_bases > 0,
            _ => true,
        };
        matches
            && (!status.compared() || self.components > 0)
            && [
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

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Health {
    pub status: Doctor,
    pub issues: u64,
    pub warnings: u64,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Scope {
    pub components: u64,
    pub registries: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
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

// Serde accepts positional sequences for structs and externally tagged
// objects for unit variants. Review artifacts use named records and strings.
pub(super) fn records(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|rows| rows.iter().all(Value::is_object))
}

pub(super) fn revisions(entries: &[Revision], retained: bool) -> bool {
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

#[derive(Default, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub version: u8,
    pub outcome: Outcome,
    #[serde(deserialize_with = "nullable")]
    pub candidate_id: Option<String>,
    #[serde(flatten)]
    pub counts: Counts,
    pub doctor: Health,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
    pub external_dependencies: Vec<Revision>,
}

impl Health {
    pub(super) fn valid(&self) -> bool {
        self.issues <= MAX_SAFE
            && self.warnings <= MAX_SAFE
            && (self.status == Doctor::IssuesFound) == (self.issues > 0)
    }
}

impl Scope {
    pub(super) fn supports_revisions(&self, resolved: usize) -> bool {
        let resolved = resolved as u64;
        resolved < self.components
            && self.registries > 0
            && self.registries <= resolved + 1
            && ((resolved == 0) == (self.registries == 1))
    }

    pub(super) fn valid(&self, changed: u64, current: bool) -> bool {
        self.components <= MAX_SAFE
            && self.registries <= self.components
            && self.components >= changed
            && (self.registries > 0 || (!current && self.components == 0))
    }
}

impl Candidate {
    fn shape(value: &Value) -> bool {
        value["outcome"].is_string()
            && value
                .get("doctor")
                .is_none_or(|doctor| doctor["status"].is_string())
            && value.get("scope").is_none_or(Value::is_object)
            && value.get("externalDependencies").is_none_or(records)
    }

    pub(super) fn classify(&self, id: Option<&str>, ambiguous: bool, minimum: u8) -> Outcome {
        if !self.outcome.compared() {
            return self.outcome;
        }
        if ambiguous || (id.is_some() && self.candidate_id.as_deref() != id) {
            return Outcome::WrongCandidate;
        }
        if self.version < minimum {
            return Outcome::NotChecked;
        }
        self.outcome
    }

    /// Versions 1 and 2 have no external revision list. A collector
    /// requesting a candidate always requires v3 or newer evidence.
    pub(super) fn legacy(mut input: Value) -> Option<Self> {
        let version = input["version"].as_u64()?;
        if !(1..=3).contains(&version)
            || (version == 1 && input.get("doctor").is_some())
            || (version < 3 && input.get("externalDependencies").is_some())
        {
            return None;
        }
        if version == 1 {
            input["doctor"] = serde_json::json!(Health::default());
            input.as_object_mut()?.swap_remove("scope");
        }
        if !Self::shape(&input) {
            return None;
        }
        if version < 3 {
            input["externalDependencies"] = Value::Array(vec![]);
        }
        let result: Self = serde_json::from_value(input).ok()?;
        (result.common_valid() && (version < 3 || result.externals_valid())).then_some(result)
    }

    fn common_valid(&self) -> bool {
        let current = self.outcome == Outcome::Current;
        self.counts.consistent(self.outcome)
            && self.doctor.valid()
            && self
                .candidate_id
                .as_deref()
                .is_none_or(|id| hash::parse(id).is_some())
            && self
                .scope
                .as_ref()
                .is_none_or(|scope| scope.valid(self.counts.components, current))
    }

    pub(super) fn externals_valid(&self) -> bool {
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
            .count();
        scope.supports_revisions(resolved)
    }
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Provenance {
    pub version: u8,
    pub plugins: Vec<Revision>,
}

impl Provenance {
    pub(super) fn shape(value: &Value) -> bool {
        records(&value["plugins"])
    }

    pub(super) fn valid(&self) -> bool {
        self.version == 1 && revisions(&self.plugins, false)
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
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
        if !Candidate::shape(&value["candidate"])
            || !value["bases"].is_string()
            || !value["typecheck"].is_string()
            || !(value["provenance"].is_null() || Provenance::shape(&value["provenance"]))
        {
            return None;
        }
        let report: Self = serde_json::from_value(value).ok()?;
        report.checked()
    }

    pub fn checked(self) -> Option<Self> {
        (self.version == 4
            && self.candidate.version == 3
            && self.candidate.common_valid()
            && self.candidate.externals_valid()
            && self.provenance.as_ref().is_none_or(Provenance::valid))
        .then_some(self)
    }
}
