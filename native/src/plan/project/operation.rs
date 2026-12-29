//! Declarative inputs for reviewed plans. Preserve field presence and ordering
//! during v1 replay, including explicit false values and optional exclusions.
use super::contract::Display;
use crate::error::{Error, Result};
use crate::invocation::{
    Invocation,
    project::{Project, Query, UpdatePreview},
};
use crate::json::present;
use serde::{Deserialize, Serialize};

/// The request stored in a project reference. Pass an [Add], [Update],
/// [Track] or [Remove] directly to [Project::plan] for a new plan.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Operation {
    Add(Add),
    Update(Update),
    Track(Track),
    Remove(Remove),
}

/// A request that can produce interactive file or shared-member conflicts.
/// Pass [Add] or [Update] directly. Use [Self::try_from] for a dynamic [Operation].
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "Operation")]
pub struct ConflictRequest(Operation);

impl From<Add> for ConflictRequest {
    fn from(request: Add) -> Self {
        Self(Operation::Add(request))
    }
}

impl From<Update> for ConflictRequest {
    fn from(request: Update) -> Self {
        Self(Operation::Update(request))
    }
}

impl TryFrom<Operation> for ConflictRequest {
    type Error = Error;

    fn try_from(request: Operation) -> Result<Self> {
        match request {
            Operation::Add(_) | Operation::Update(_) => Ok(Self(request)),
            Operation::Track(_) | Operation::Remove(_) => {
                Err(Error::validation("Expected add or update."))
            }
        }
    }
}

impl From<ConflictRequest> for Operation {
    fn from(request: ConflictRequest) -> Self {
        request.0
    }
}

fn names(items: impl IntoIterator<Item = impl Into<String>>) -> Vec<String> {
    items.into_iter().map(Into::into).collect()
}

/// Install components from a registry.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Add {
    pub registry: String,
    pub components: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub portable: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overwrite: Option<bool>,
    /// Override the policy for caching originals, including an explicit opt-out.
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save_base: Option<bool>,
    /// Ask about conflicting CSS and JSON members after file choices.
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_documents: Option<bool>,
}

impl Add {
    /// Select one or more components. An empty selection is rejected by the planner.
    pub fn new(
        registry: impl Into<String>,
        components: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            registry: registry.into(),
            components: names(components),
            portable: None,
            overwrite: None,
            save_base: None,
            review_documents: None,
        }
    }
}

impl From<Add> for Operation {
    fn from(request: Add) -> Self {
        Self::Add(request)
    }
}

/// Update tracked components. The default selects the entire project.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Update {
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registry: Option<String>,
    /// Omit to select all matching components. An empty list is invalid.
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub components: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub portable: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overwrite: Option<bool>,
    /// Override the policy for caching originals, including an explicit opt-out.
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save_base: Option<bool>,
    /// Ask about conflicting CSS and JSON members after file choices.
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_documents: Option<bool>,
}

impl From<Update> for Operation {
    fn from(request: Update) -> Self {
        Self::Update(request)
    }
}

/// Record existing files after verifying them against their registry.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Track {
    pub registry: String,
    pub components: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub portable: Option<bool>,
    /// Use a historical Git revision as the basis for verification.
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

impl Track {
    /// Select one or more components. An empty selection is rejected by the planner.
    pub fn new(
        registry: impl Into<String>,
        components: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            registry: registry.into(),
            components: names(components),
            portable: None,
            from: None,
        }
    }
}

impl From<Track> for Operation {
    fn from(request: Track) -> Self {
        Self::Track(request)
    }
}

/// Stop tracking the selected components and remove eligible managed files.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Remove {
    #[serde(default, deserialize_with = "present")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registry: Option<String>,
    pub components: Vec<String>,
}

impl Remove {
    /// Select one or more components. An empty selection is rejected by the planner.
    pub fn new(components: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            registry: None,
            components: names(components),
        }
    }
}

impl From<Remove> for Operation {
    fn from(request: Remove) -> Self {
        Self::Remove(request)
    }
}

impl Operation {
    pub(super) fn arguments(&self, project: &Project, display: &Display) -> Result<Invocation> {
        let query = match self {
            Self::Remove(r) => Query::Remove {
                registry: r.registry.clone(),
                components: r.components.clone(),
            },
            Self::Track(t) => Query::Track {
                registry: t.registry.clone(),
                components: t.components.clone(),
                from: t.from.clone(),
                portable: t.portable.unwrap_or_default(),
                diff: display.diff,
                bases: false,
            },
            Self::Add(a) => Query::Add {
                registry: a.registry.clone(),
                components: a.components.clone(),
                portable: a.portable.unwrap_or_default(),
                overwrite: a.overwrite.unwrap_or_default(),
                diff: display.diff,
                typecheck: None,
            },
            Self::Update(u) => Query::Update(UpdatePreview {
                registry: u.registry.clone(),
                components: u.components.clone(),
                exclude: u.exclude.clone().unwrap_or_default(),
                merge: u.merge.unwrap_or_default(),
                portable: u.portable.unwrap_or_default(),
                overwrite: u.overwrite.unwrap_or_default(),
                diff: display.diff,
                explain: display.explain,
                ..UpdatePreview::default()
            }),
        };
        query.arguments(project)
    }

    pub(super) fn save_base(&self) -> Option<bool> {
        match self {
            Self::Track(_) | Self::Remove(_) => None,
            Self::Add(a) => a.save_base,
            Self::Update(u) => u.save_base,
        }
    }

    pub(super) fn review_documents(&self) -> bool {
        match self {
            Self::Track(_) | Self::Remove(_) => false,
            Self::Add(a) => a.review_documents.unwrap_or_default(),
            Self::Update(u) => u.review_documents.unwrap_or_default(),
        }
    }
}
