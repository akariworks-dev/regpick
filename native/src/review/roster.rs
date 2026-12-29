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

pub(super) fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub(super) fn name(text: &str) -> bool {
    !text.is_empty() && text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') == text
}

#[derive(Deserialize)]
struct Row {
    project: String,
    owner: String,
    #[serde(default, deserialize_with = "present")]
    profile: Option<String>,
    #[serde(default)]
    summary: Value,
}

pub(super) struct Roster {
    pub projects: Vec<Project>,
    pub approval: Option<Approval>,
    pub candidate: Option<String>,
    pub external: bool,
    pub ambiguous: bool,
}

impl Roster {
    pub fn parse(
        rows: Vec<Value>,
        expected: Option<String>,
        options: Value,
        readiness: bool,
    ) -> Result<Self> {
        if readiness && expected.is_none() {
            return Err(Error::validation("Expected a candidate SHA-256."));
        }
        if expected
            .as_deref()
            .is_some_and(|id| hash::parse(id).is_none())
        {
            return Err(Error::validation("Invalid expected candidate SHA-256."));
        }
        let approval = options
            .get("approval")
            .cloned()
            .map(Approval::parse)
            .transpose()?;
        if let (Some(approval), Some(expected)) = (&approval, &expected)
            && approval.candidate != *expected
        {
            return Err(Error::validation(
                "Revision approval belongs to another candidate.",
            ));
        }
        let mut projects = Vec::with_capacity(rows.len());
        for input in rows {
            let row: Row = serde_json::from_value(input).map_err(|_| {
                Error::validation("Invalid project, owner or profile in review roster.")
            })?;
            if !row.profile.as_deref().is_none_or(name) {
                return Err(Error::validation("Expected a non-empty profile name."));
            }
            let summary = if readiness {
                Summary::decode(row.summary).unwrap_or_default()
            } else {
                Summary {
                    candidate: Candidate::legacy(row.summary).unwrap_or_default(),
                    ..Summary::default()
                }
            };
            projects.push(Project {
                project: row.project,
                owner: row.owner,
                profile: row.profile,
                summary,
            });
        }
        let mut names = HashSet::with_capacity(projects.len());
        let mut ids = HashSet::new();
        let mut external = readiness || options["requireExternalRevisions"] == true;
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
