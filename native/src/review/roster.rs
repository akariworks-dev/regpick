//! Trusted membership and candidate selection stay separate from the
//! untrusted summaries. Missing or invalid observations keep their row.
use super::approval::Approval;
use super::assess::Project;
use super::model::{Candidate, Summary};
use crate::error::{Error, Result};
use crate::hash;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;

use crate::json::{name, present};

/// Trusted membership and labels plus one untrusted, versioned observation.
/// A missing or malformed summary keeps its place in the report.
#[derive(Debug, Deserialize)]
pub struct ReviewProject {
    pub project: String,
    pub owner: String,
    #[serde(default, deserialize_with = "present")]
    pub profile: Option<String>,
    #[serde(default)]
    pub summary: Value,
}

impl ReviewProject {
    pub fn new(project: impl Into<String>, owner: impl Into<String>, summary: Value) -> Self {
        Self {
            project: project.into(),
            owner: owner.into(),
            profile: None,
            summary,
        }
    }
}

/// The default policy requires healthy doctor evidence. A candidate or
/// explicit approval also requires revision evidence.
#[derive(Debug, Default)]
pub struct ReleasePolicy {
    pub candidate: Option<String>,
    pub require_external_revisions: bool,
    pub approval: Option<Approval>,
}

pub(super) struct Roster {
    pub projects: Vec<Project>,
    pub approval: Option<Approval>,
    pub candidate: Option<String>,
    pub external: bool,
    pub ambiguous: bool,
}

impl Roster {
    pub fn release(rows: Vec<ReviewProject>, policy: ReleasePolicy) -> Result<Self> {
        Self::build(rows, policy, |value| {
            Candidate::legacy(value).map(|candidate| Summary {
                candidate,
                ..Summary::default()
            })
        })
    }

    pub fn readiness(
        rows: Vec<ReviewProject>,
        id: String,
        approval: Option<Approval>,
    ) -> Result<Self> {
        let policy = ReleasePolicy {
            candidate: Some(id),
            require_external_revisions: true,
            approval,
        };
        Self::build(rows, policy, Summary::decode)
    }

    fn build(
        rows: Vec<ReviewProject>,
        policy: ReleasePolicy,
        decode: impl Fn(Value) -> Option<Summary>,
    ) -> Result<Self> {
        let ReleasePolicy {
            candidate: expected,
            approval,
            require_external_revisions,
        } = policy;
        if expected
            .as_deref()
            .is_some_and(|id| hash::parse(id).is_none())
        {
            return Err(Error::validation("Invalid expected candidate SHA-256."));
        }
        if let (Some(approval), Some(expected)) = (&approval, &expected)
            && approval.candidate != *expected
        {
            return Err(Error::validation(
                "Revision approval belongs to another candidate.",
            ));
        }
        let mut projects = Vec::with_capacity(rows.len());
        for row in rows {
            if !row.profile.as_deref().is_none_or(name) {
                return Err(Error::validation("Expected a non-empty profile name."));
            }
            let summary = decode(row.summary).unwrap_or_default();
            projects.push(Project {
                project: row.project,
                owner: row.owner,
                profile: row.profile,
                summary,
            });
        }
        let mut names = HashSet::with_capacity(projects.len());
        let mut ids = HashSet::new();
        let mut external = require_external_revisions;
        for project in &projects {
            if !name(&project.project) || !names.insert(project.project.as_str()) {
                return Err(Error::validation(
                    "Every expected project needs a unique name.",
                ));
            }
            let summary = &project.summary.candidate;
            if let Some(id) = &summary.candidate_id {
                ids.insert(id.as_str());
            }
            external |= summary.version == 3;
        }
        if let Some(approval) = &approval {
            approval.check_roster(&names)?;
        }
        let candidate = expected
            .or_else(|| approval.as_ref().map(|a| a.candidate.clone()))
            .or_else(|| {
                if ids.len() == 1 {
                    ids.iter().next().map(|id| (*id).to_owned())
                } else {
                    None
                }
            });
        let ambiguous = candidate.is_none() && ids.len() > 1;
        external |= candidate.is_some() || !ids.is_empty();
        Ok(Self {
            projects,
            approval,
            candidate,
            external,
            ambiguous,
        })
    }
}
