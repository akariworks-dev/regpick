//! Build the same command inputs from SDK values without parsing argv.
//! A name or path can never inject a flag. The selector for a write is
//! deliberately absent, including for add, track, update and remove.
use super::{Command, Invocation};
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Read {
    Status,
    Doctor,
    List,
    Validate,
    Add,
    Track,
    Update,
    Remove,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum Typecheck {
    Default(bool),
    Project(String),
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub(crate) struct Options {
    pub registry: Option<String>,
    pub components: Vec<String>,
    pub exclude: Vec<String>,
    pub format: Option<String>,
    pub merge: bool,
    pub portable: bool,
    pub overwrite: bool,
    pub from: Option<String>,
    pub bases: bool,
    pub diff: bool,
    pub explain: bool,
    pub candidate: Option<String>,
    pub typecheck: Option<Typecheck>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    pub command: Read,
    pub source: Option<String>,
    pub options: Options,
}

impl Query {
    pub(crate) fn arguments(self, root: PathBuf, offline: bool) -> Invocation {
        let options = self.options;
        let command = match self.command {
            Read::Status => Command::Status,
            Read::Doctor => Command::Doctor,
            Read::List => Command::List,
            Read::Validate => Command::Validate,
            Read::Add => Command::Add,
            Read::Track => Command::Track,
            Read::Update => Command::Update,
            Read::Remove => Command::Remove,
        };
        let typecheck = matches!(
            options.typecheck,
            Some(Typecheck::Default(true) | Typecheck::Project(_))
        );
        let tsconfig = match options.typecheck {
            Some(Typecheck::Project(file)) => Some(file),
            _ => None,
        };
        let names = |names: Vec<String>| {
            names
                .into_iter()
                .collect::<indexmap::IndexSet<_>>()
                .into_iter()
                .collect()
        };
        let mut words = Vec::from_iter(self.source);
        let select = if command == Command::Validate {
            names(options.components)
        } else {
            words.extend(options.components);
            Vec::new()
        };
        Invocation {
            root,
            command,
            machine: true,
            preview: command.previewable(),
            words,
            select,
            exclude: names(options.exclude),
            offline,
            typecheck,
            tsconfig,
            bases: options.bases,
            portable: options.portable,
            diff: options.diff,
            overwrite: options.overwrite,
            merge: options.merge,
            explain: options.explain,
            registry: options.registry,
            format: options.format,
            from: options.from,
            candidate: options.candidate,
            ..Invocation::default()
        }
    }
}
