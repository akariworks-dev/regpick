//! Read-only plans, replayable answers and the reference for a reviewed write.

use super::super::conflicts::Answer;
use super::Operation;
use crate::error::{Error, Result};
use crate::hash;
use crate::invocation::{Invocation, project::Project};
use crate::packages::Execution;
use crate::questions::{DocumentQuestion, FileQuestion};
use serde::{Deserialize, Serialize};
use serde_json::Value;

fn invalid() -> Error {
    Error::validation("Invalid project request, answers or consent.")
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Display {
    pub diff: bool,
    pub explain: bool,
}

crate::json::record! {
    /// A stable choice shared by file and shared-document conflicts.
    /// Field order is canonical for the operation digest.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct Decision {
        pub choice: Answer,
        pub id: String,
    }
}

/// Answer one question or a group of simultaneously active questions.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Selection {
    Single(Decision),
    Group { ids: Vec<String>, choice: Answer },
}

impl Selection {
    pub fn single(id: impl Into<String>, choice: Answer) -> Self {
        Self::Single(Decision {
            id: id.into(),
            choice,
        })
    }

    pub fn group(ids: impl IntoIterator<Item = impl Into<String>>, choice: Answer) -> Self {
        Self::Group {
            ids: ids.into_iter().map(Into::into).collect(),
            choice,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Resume {
    pub draft_id: String,
    pub answers: Vec<Selection>,
}

fn resume<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<Resume>, D::Error> {
    crate::json::named(d).map(Some)
}

crate::json::record! {
    input
    /// A request plus optional presentation settings or a resumed draft.
    /// Display options affect only this read and never grant write permission.
    #[must_use]
    #[derive(Debug)]
    pub struct Plan {
        pub(super) request: Operation,
        #[serde(default)]
        pub(super) answers: Vec<Decision>,
        #[serde(default, deserialize_with = "resume")]
        pub(super) resume: Option<Resume>,
        #[serde(deserialize_with = "crate::json::named")]
        pub(super) display: Display,
    }
}

impl<T: Into<Operation>> From<T> for Plan {
    fn from(request: T) -> Self {
        Self::new(request)
    }
}

impl Plan {
    /// Start a read-only plan. [Project::plan] also accepts the operation directly.
    pub fn new(request: impl Into<Operation>) -> Self {
        Self {
            request: request.into(),
            answers: Vec::new(),
            resume: None,
            display: Display::default(),
        }
    }

    /// Include file patches when available.
    pub fn with_diff(mut self) -> Self {
        self.display.diff = true;
        self
    }

    /// Include the explanation of the proposed update.
    pub fn with_explanation(mut self) -> Self {
        self.display.explain = true;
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

crate::json::record! {
    /// Persist the entire reference, including its ordered answers, for a
    /// later [Project::apply]. No external data or permission is trusted.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct ProjectReference {
        pub version: u8,
        pub request: Operation,
        pub answers: Vec<Decision>,
        pub plan_id: String,
    }
}

/// Request and decisions used to recreate the questions in a draft.
#[derive(Debug, Serialize)]
pub struct Replay {
    pub version: u8,
    pub request: Operation,
    pub answers: Vec<Decision>,
}

/// A pending file or document review. Pass one or more active selections
/// to [ProjectDraft::resume] and submit the result to [Project::plan].
#[derive(Debug, Serialize)]
#[serde(tag = "status", rename = "needs_decision", rename_all = "camelCase")]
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
    pub fn resume(self, answers: impl Into<Vec<Selection>>) -> Result<Plan> {
        let answers = answers.into();
        if self.replay.version != 1 || answers.is_empty() {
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

/// Only a ready plan supplies a reference that can be reviewed and applied.
#[must_use = "inspect the plan for remaining decisions before applying"]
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
    Stale,
    // Preserve the same tagged draft when returned alone or within a report.
    #[serde(untagged)]
    NeedsDecision(ProjectDraft),
}
