//! The SDK accepts declarative operations. A caller cannot supply a target,
//! command, package declaration, working tree snapshot or candidate to apply.
use super::super::conflicts::Answer;
use crate::invocation::project::{Options, Query, Read};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Operation {
    Track {
        registry: String,
        components: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        portable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        from: Option<String>,
    },
    Remove {
        #[serde(skip_serializing_if = "Option::is_none")]
        registry: Option<String>,
        components: Vec<String>,
    },
    Add {
        registry: String,
        components: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        portable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        overwrite: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        save_base: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        review_documents: Option<bool>,
    },
    Update {
        #[serde(skip_serializing_if = "Option::is_none")]
        registry: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        components: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        exclude: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        merge: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        portable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        overwrite: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        save_base: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        review_documents: Option<bool>,
    },
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Display {
    diff: bool,
    explain: bool,
}

impl Operation {
    pub(super) fn query(&self, display: &Display) -> Query {
        let mut options = Options {
            diff: display.diff,
            explain: display.explain,
            ..Options::default()
        };
        let (command, source) = match self {
            Self::Remove {
                registry,
                components,
            } => {
                options.registry.clone_from(registry);
                options.components.clone_from(components);
                (Read::Remove, None)
            }
            Self::Track {
                registry,
                components,
                portable,
                from,
            } => {
                options.from.clone_from(from);
                options.components.clone_from(components);
                options.portable = portable.unwrap_or_default();
                (Read::Track, Some(registry.clone()))
            }
            Self::Add {
                registry,
                components,
                portable,
                overwrite,
                ..
            } => {
                options.components.clone_from(components);
                options.portable = portable.unwrap_or_default();
                options.overwrite = overwrite.unwrap_or_default();
                (Read::Add, Some(registry.clone()))
            }
            Self::Update {
                registry,
                components,
                exclude,
                merge,
                portable,
                overwrite,
                ..
            } => {
                options.components = components.clone().unwrap_or_default();
                options.exclude = exclude.clone().unwrap_or_default();
                options.registry.clone_from(registry);
                options.merge = merge.unwrap_or_default();
                options.portable = portable.unwrap_or_default();
                options.overwrite = overwrite.unwrap_or_default();
                (Read::Update, None)
            }
        };
        Query {
            command,
            source,
            options,
        }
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Decision {
    pub id: String,
    pub choice: Answer,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Selection {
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
pub(crate) struct Plan {
    pub(super) request: Operation,
    #[serde(default)]
    pub(super) answers: Vec<Decision>,
    pub(super) resume: Option<Resume>,
    pub(super) display: Display,
}
