//! Conflict questions for a [`crate::ProjectDraft`]. Answer with the
//! supplied IDs. A draft can be displayed but cannot authorize a write.
pub use crate::merge::Issue;
pub use crate::packages::Reason as PackageReason;
pub use regpick_merge::Conflict;
use serde::{Serialize, Serializer};

/// One resource in a [conflict review](crate::ConflictReview). File issues
/// retain the distinction between the size and edit limits inside Rust.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ResourceConflict {
    File {
        id: String,
        component: String,
        path: String,
        /// Absent for an ordinary local edit.
        #[serde(rename = "reason", serialize_with = "file_reason")]
        issue: Option<Issue>,
    },
    Package {
        name: String,
        reason: PackageReason,
        /// Stable lockfile keys. One component can have several requirements.
        owners: Vec<String>,
    },
    #[serde(untagged)]
    Document(DocumentConflict),
}

fn file_reason<S: Serializer>(issue: &Option<Issue>, output: S) -> Result<S::Ok, S::Error> {
    output.serialize_str(issue.map_or("local", Issue::name))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub struct ConflictCounts {
    pub file: usize,
    pub css_variable: usize,
    pub json_property: usize,
    pub package: usize,
}

/// Matches the three v1 wire states for an optional display patch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Diff {
    Omitted,
    Unavailable,
    Patch(String),
}

impl Diff {
    fn omitted(&self) -> bool {
        matches!(self, Self::Omitted)
    }
}

#[derive(Debug, Serialize)]
pub struct FileQuestion {
    pub id: String,
    pub component: String,
    pub source: String,
    pub path: String,
    /// Absent for an ordinary local edit without a merge diagnosis.
    #[serde(flatten, serialize_with = "issue_fields")]
    pub issue: Option<Issue>,
    #[serde(skip_serializing_if = "Diff::omitted")]
    pub diff: Diff,
}

// One typed cause determines both v1 fields. Do not retain a second
// independent limit tag that could disagree with the cause.
fn issue_fields<S: Serializer>(cause: &Option<Issue>, output: S) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Fields {
        issue: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<&'static str>,
    }
    cause
        .map(|issue| Fields {
            issue: issue.name(),
            limit: issue.limit(),
        })
        .serialize(output)
}

/// Selecting this ID skips a component. A value choice uses the question ID.
#[derive(Clone, Debug, Serialize)]
pub struct Owner {
    pub id: String,
    pub owner: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    DifferingRequirements,
    Missing,
    Important,
    Modified,
    LocalValue,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Position {
    pub line: u32,
    pub column: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Member {
    JsonProperty {
        pointer: String,
    },
    CssVariable {
        selector: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        position: Option<Position>,
    },
}

/// Identifies a conflicting member without disclosing either proposed value.
#[derive(Clone, Debug, Serialize)]
pub struct DocumentConflict {
    pub path: String,
    pub owners: Vec<String>,
    pub reason: Reason,
    #[serde(flatten)]
    pub member: Member,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentQuestion {
    pub id: String,
    pub conflict: DocumentConflict,
    pub allow_local: bool,
    pub allow_registry: bool,
    /// Only owners in the current selection are available to skip.
    pub owners: Vec<Owner>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn file_questions_preserve_v1_presence_and_limit_fields() {
        let wire = |issue, diff| {
            serde_json::to_value(FileQuestion {
                id: "a".repeat(64),
                component: "button".into(),
                source: "ui.json".into(),
                path: "button.ts".into(),
                issue,
                diff,
            })
            .unwrap()
        };
        let local = wire(None, Diff::Omitted);
        for field in ["issue", "limit", "diff"] {
            assert!(local.get(field).is_none());
        }
        let unavailable = wire(Some(Issue::MissingBase), Diff::Unavailable);
        assert_eq!(unavailable["issue"], "missing_base");
        assert!(unavailable.get("limit").is_none());
        assert_eq!(unavailable.get("diff"), Some(&json!(null)));
        for (cause, limit) in [
            (Conflict::TooLarge, "size"),
            (Conflict::TooComplex, "complexity"),
        ] {
            let patch = wire(Some(Issue::Text(cause)), Diff::Patch("patch".into()));
            assert_eq!(patch["issue"], "too_large");
            assert_eq!(patch["limit"], limit);
            assert_eq!(patch["diff"], "patch");
        }
    }
}
