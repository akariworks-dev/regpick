//! Collect the initial conflicts once. The command and project protocols
//! use different outer fields and share the same ordered evidence.
use super::installation::Prepared;
use super::project::ProjectDraft;
use super::request::Kind;
use crate::packages;
use crate::questions::{ConflictCounts, Member, ResourceConflict};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Initial inspection from [Project::conflicts](crate::Project::conflicts).
/// A report with no questions still requires a plan before a write.
#[derive(Debug, Serialize)]
pub struct ConflictReview {
    version: u8,
    #[serde(flatten)]
    report: Report,
    /// Resume this draft to make the first file or document choices.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft: Option<ProjectDraft>,
}

impl ConflictReview {
    pub fn counts(&self) -> ConflictCounts {
        self.report.counts
    }

    pub fn conflicts(&self) -> &[ResourceConflict] {
        &self.report.conflicts
    }

    /// Package specifications that could not be verified are warnings.
    pub fn unverified_packages(&self) -> &[String] {
        &self.report.unverified_packages
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename = "reviewed", rename_all = "camelCase")]
pub(super) struct Report {
    total: usize,
    counts: ConflictCounts,
    conflicts: Vec<ResourceConflict>,
    unverified_packages: Vec<String>,
}

impl Report {
    pub(super) fn build(kind: Kind, plan: &Prepared) -> Self {
        let mut conflicts = Vec::new();
        for change in plan.session.changes.iter().rev().filter(|c| c.changed) {
            for file in change.files.iter().filter(|f| f.conflict()) {
                conflicts.push(ResourceConflict::File {
                    id: file.conflict_id(kind, &change.source, &change.item.name),
                    component: change.item.name.clone(),
                    path: file.path.clone(),
                    issue: file.issue,
                });
            }
        }
        let mut counts = ConflictCounts {
            file: conflicts.len(),
            package: plan.resolution.conflicts.len(),
            ..Default::default()
        };
        for question in &plan.documents.questions {
            match question.conflict.member {
                Member::CssVariable { .. } => counts.css_variable += 1,
                Member::JsonProperty { .. } => counts.json_property += 1,
            }
            conflicts.push(ResourceConflict::Document(question.conflict.clone()));
        }
        if counts.package > 0 {
            collect_packages(plan, &mut conflicts);
        }
        Self {
            total: conflicts.len(),
            counts,
            conflicts,
            unverified_packages: plan
                .resolution
                .warnings
                .iter()
                .map(|w| w.package.clone())
                .collect(),
        }
    }

    pub(super) fn review(self, draft: Option<ProjectDraft>) -> ConflictReview {
        ConflictReview {
            version: 1,
            report: self,
            draft,
        }
    }

    pub(super) fn command(self, kind: Kind) -> Value {
        #[derive(Serialize)]
        #[serde(tag = "command", rename = "conflicts", rename_all = "camelCase")]
        struct Command {
            schema_version: u8,
            operation: &'static str,
            #[serde(flatten)]
            report: Report,
        }
        json!(Command {
            schema_version: 1,
            operation: kind.name(),
            report: self
        })
    }
}

fn collect_packages(plan: &Prepared, conflicts: &mut Vec<ResourceConflict>) {
    // Keep an owner set only for disputed packages, even in a large project.
    let mut owners: HashMap<_, HashSet<&str>> = plan
        .resolution
        .conflicts
        .iter()
        .map(|issue| (issue.package.as_str(), HashSet::new()))
        .collect();
    for (key, record) in &plan.next.components {
        for raw in record
            .dependencies
            .iter()
            .chain(&record.dev_dependencies)
            .flatten()
        {
            if let Some(keys) = owners.get_mut(packages::spec(raw).0) {
                keys.insert(key);
            }
        }
    }
    for issue in &plan.resolution.conflicts {
        let mut keys = owners[issue.package.as_str()]
            .iter()
            .copied()
            .collect::<Vec<_>>();
        keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        conflicts.push(ResourceConflict::Package {
            name: issue.package.clone(),
            owners: keys.into_iter().map(String::from).collect(),
            reason: issue.reason,
        });
    }
}
