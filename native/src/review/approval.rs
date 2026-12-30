//! The approval comes only from the collector. No untrusted artifact can
//! choose its expected revisions, project assignment or profile.
use super::model::Revision;
use crate::error::{Error, Result};
use crate::hash;
use crate::json::name;
use regpick_policy::{Digest, RevisionMatch, compare_revision};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Baseline {
    candidate_id: String,
    projects: Vec<Approved>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approved {
    project: String,
    #[serde(default, deserialize_with = "crate::json::present")]
    profile: Option<String>,
    entries: Vec<Revision>,
}

#[derive(Debug)]
struct Expected {
    profile: Option<String>,
    entries: HashMap<String, Digest>,
}

/// A validated set of revision expectations from the trusted collector.
/// Parse this separately from project summaries.
#[derive(Debug)]
pub struct Approval {
    pub(super) candidate: String,
    projects: HashMap<String, Expected>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum Finding {
    MissingApproval,
    WrongProfile,
    NotChecked,
    Changed { id: String },
    Missing { id: String },
    Unexpected { id: String },
    Retained { id: String },
}

impl Finding {
    pub fn id(&self) -> Option<&str> {
        match self {
            Self::MissingApproval | Self::WrongProfile | Self::NotChecked => None,
            Self::Changed { id }
            | Self::Missing { id }
            | Self::Unexpected { id }
            | Self::Retained { id } => Some(id),
        }
    }
}

impl Approval {
    pub fn parse(input: Value) -> Result<Self> {
        let invalid = || Error::validation("Invalid revision approval.");
        if !input["projects"].as_array().is_some_and(|rows| {
            rows.iter()
                .all(|row| super::model::records(&row["entries"]))
        }) {
            return Err(invalid());
        }
        let baseline: Baseline = serde_json::from_value(input).map_err(|_| invalid())?;
        if hash::parse(&baseline.candidate_id).is_none() {
            return Err(invalid());
        }
        let mut projects = HashMap::with_capacity(baseline.projects.len());
        for approved in baseline.projects {
            if !name(&approved.project) || !approved.profile.as_deref().is_none_or(name) {
                return Err(invalid());
            }
            let mut entries = HashMap::with_capacity(approved.entries.len());
            for entry in approved.entries {
                let revision = entry
                    .revision
                    .as_deref()
                    .and_then(hash::parse)
                    .ok_or_else(invalid)?;
                if hash::parse(&entry.id).is_none() {
                    return Err(invalid());
                }
                if entries.insert(entry.id, revision).is_some() {
                    return Err(Error::validation("Duplicate item in revision approval."));
                }
            }
            if projects
                .insert(
                    approved.project,
                    Expected {
                        profile: approved.profile,
                        entries,
                    },
                )
                .is_some()
            {
                return Err(Error::validation("Duplicate project in revision approval."));
            }
        }
        Ok(Self {
            candidate: baseline.candidate_id,
            projects,
        })
    }

    pub(super) fn check_roster(&self, names: &HashSet<&str>) -> Result<()> {
        if self
            .projects
            .keys()
            .any(|key| !names.contains(key.as_str()))
        {
            return Err(Error::validation(
                "Revision approval names a project outside the expected roster.",
            ));
        }
        Ok(())
    }

    pub(super) fn check(
        &self,
        project: &str,
        profile: Option<&str>,
        entries: Option<&[Revision]>,
    ) -> Vec<Finding> {
        let Some(expected) = self.projects.get(project) else {
            return vec![Finding::MissingApproval];
        };
        if expected.profile.as_deref() != profile {
            return vec![Finding::WrongProfile];
        }
        let Some(entries) = entries else {
            return vec![Finding::NotChecked];
        };
        // Compare each item exactly once. Only findings need sorting.
        let mut unseen: HashSet<_> = expected.entries.keys().map(String::as_str).collect();
        let mut findings = Vec::new();
        let mut compare = |id: &str, observed: Option<Option<Digest>>| {
            let code = compare_revision(expected.entries.get(id).copied(), observed);
            let id = || id.to_owned();
            let finding = match code {
                RevisionMatch::Missing => Finding::Missing { id: id() },
                RevisionMatch::Unexpected => Finding::Unexpected { id: id() },
                RevisionMatch::Retained => Finding::Retained { id: id() },
                RevisionMatch::Changed => Finding::Changed { id: id() },
                RevisionMatch::Same => return,
            };
            findings.push(finding);
        };
        for entry in entries {
            unseen.remove(entry.id.as_str());
            compare(
                &entry.id,
                Some(entry.revision.as_deref().and_then(hash::parse)),
            );
        }
        for id in unseen {
            compare(id, None);
        }
        findings.sort_unstable_by(|a, b| a.id().cmp(&b.id()));
        findings
    }
}
