//! The SDK accepts declarative operations. A caller cannot supply a target,
//! command, package declaration, working tree snapshot or candidate to apply.
use super::super::conflicts::Answer;
use crate::error::{Error, Result};
use crate::hash;
use crate::invocation::{
    Invocation,
    project::{Project, Query, Update},
};
use crate::json::present;
use crate::packages::Execution;
use crate::questions::{DocumentQuestion, FileQuestion};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Operation {
    Track {
        registry: String,
        components: Vec<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        portable: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        from: Option<String>,
    },
    Remove {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        registry: Option<String>,
        components: Vec<String>,
    },
    Add {
        registry: String,
        components: Vec<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        portable: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        overwrite: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        save_base: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        review_documents: Option<bool>,
    },
    Update {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        registry: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        components: Option<Vec<String>>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        exclude: Option<Vec<String>>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        merge: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        portable: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        overwrite: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        save_base: Option<bool>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        review_documents: Option<bool>,
    },
}

fn invalid() -> Error {
    Error::validation("Invalid project request, answers or consent.")
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Display {
    diff: bool,
    explain: bool,
}

impl Operation {
    pub(super) fn arguments(&self, project: &Project, display: &Display) -> Result<Invocation> {
        let query = match self {
            Self::Remove {
                registry,
                components,
            } => Query::Remove {
                registry: registry.clone(),
                components: components.clone(),
            },
            Self::Track {
                registry,
                components,
                portable,
                from,
            } => Query::Track {
                registry: registry.clone(),
                components: components.clone(),
                from: from.clone(),
                portable: portable.unwrap_or_default(),
                diff: false,
                bases: false,
            },
            Self::Add {
                registry,
                components,
                portable,
                overwrite,
                ..
            } => Query::Add {
                registry: registry.clone(),
                components: components.clone(),
                portable: portable.unwrap_or_default(),
                overwrite: overwrite.unwrap_or_default(),
                diff: false,
                typecheck: None,
            },
            Self::Update {
                registry,
                components,
                exclude,
                merge,
                portable,
                overwrite,
                ..
            } => Query::Update(Update {
                registry: registry.clone(),
                components: components.clone(),
                exclude: exclude.clone().unwrap_or_default(),
                merge: merge.unwrap_or_default(),
                portable: portable.unwrap_or_default(),
                overwrite: overwrite.unwrap_or_default(),
                ..Update::default()
            }),
        };
        let mut args = query.arguments(project)?;
        args.diff = display.diff;
        args.explain = display.explain;
        Ok(args)
    }

    pub(super) fn save_base(&self) -> Option<bool> {
        match self {
            Self::Track { .. } | Self::Remove { .. } => None,
            Self::Add { save_base, .. } | Self::Update { save_base, .. } => *save_base,
        }
    }

    pub(super) fn review_documents(&self) -> bool {
        match self {
            Self::Track { .. } | Self::Remove { .. } => false,
            Self::Add {
                review_documents, ..
            }
            | Self::Update {
                review_documents, ..
            } => review_documents.unwrap_or_default(),
        }
    }
}

/// A stable choice shared by file and shared-document conflicts.
/// Field order is canonical for the operation digest.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    pub choice: Answer,
    pub id: String,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Selection {
    Single(Decision),
    Group { ids: Vec<String>, choice: Answer },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Resume {
    pub draft_id: String,
    pub answers: Vec<Selection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub(super) request: Operation,
    #[serde(default)]
    pub(super) answers: Vec<Decision>,
    pub(super) resume: Option<Resume>,
    pub(super) display: Display,
}

impl Plan {
    /// Start a read-only plan. No display option grants permission to write.
    pub fn new(request: Operation) -> Self {
        Self {
            request,
            answers: Vec::new(),
            resume: None,
            display: Display::default(),
        }
    }

    pub fn display(mut self, diff: bool, explain: bool) -> Self {
        self.display = Display { diff, explain };
        self
    }

    pub(super) fn arguments(&self, project: &Project) -> Result<Invocation> {
        let valid = |d: &Decision| hash::parse(&d.id).is_some();
        if !self.answers.iter().all(valid) {
            return Err(invalid());
        }
        if let Some(resume) = &self.resume {
            let valid_answers = !resume.answers.is_empty()
                && resume.answers.iter().all(|a| match a {
                    Selection::Single(answer) => valid(answer),
                    Selection::Group { ids, .. } => {
                        !ids.is_empty() && ids.iter().all(|id| hash::parse(id).is_some())
                    }
                });
            if !valid_answers || hash::parse(&resume.draft_id).is_none() {
                return Err(invalid());
            }
        }
        self.request.arguments(project, &self.display)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectReference {
    pub version: u8,
    pub request: Operation,
    pub answers: Vec<Decision>,
    pub plan_id: String,
}

#[derive(Debug, Serialize)]
pub struct Replay {
    pub version: u8,
    pub request: Operation,
    pub answers: Vec<Decision>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDraft {
    pub draft_id: String,
    pub replay: Replay,
    pub questions: Vec<FileQuestion>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub documents: Vec<DocumentQuestion>,
}

impl ProjectDraft {
    /// Only the request and previous choices are replayed. The engine
    /// reconstructs active questions and checks the draft before answering.
    pub fn resume(self, answers: Vec<Selection>) -> Result<Plan> {
        if self.replay.version != 1 {
            return Err(invalid());
        }
        Ok(Plan {
            request: self.replay.request,
            answers: self.replay.answers,
            resume: Some(Resume {
                draft_id: self.draft_id,
                answers,
            }),
            display: Display::default(),
        })
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ProjectPlan {
    Ready {
        #[serde(rename = "ref")]
        reference: ProjectReference,
        execution: Execution,
        view: Value,
    },
    Unchanged {
        view: Value,
    },
    Blocked {
        view: Value,
    },
    NeedsDecision(ProjectDraft),
    Stale,
}
