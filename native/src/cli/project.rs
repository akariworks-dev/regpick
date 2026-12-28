//! Build the same command inputs from SDK values without parsing argv.
//! A name or path can never inject a flag. The selector for a write is
//! deliberately absent, including for add, track, update and remove.
use super::{Args, Command};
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
    pub(crate) fn arguments(self, root: PathBuf, offline: bool) -> Args {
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
        let mut args = Args {
            root,
            command,
            structured: true,
            ..Args::default()
        };
        let mut enable = |key: &str| {
            args.flags.insert(key.into(), Vec::new());
        };
        enable("json");
        if matches!(
            command,
            Command::Add | Command::Track | Command::Update | Command::Remove
        ) {
            enable("dry-run");
        }
        for (flag, value) in [
            ("offline", offline),
            ("bases", options.bases),
            ("portable", options.portable),
            ("diff", options.diff),
            ("overwrite", options.overwrite),
            ("merge", options.merge),
            ("explain", options.explain),
        ] {
            if value {
                enable(flag);
            }
        }
        match options.typecheck {
            Some(Typecheck::Default(true)) => enable("typecheck"),
            Some(Typecheck::Project(file)) => {
                enable("typecheck");
                args.flags.insert("tsconfig".into(), vec![file]);
            }
            _ => {}
        }
        for (flag, value) in [
            ("registry", options.registry),
            ("format", options.format),
            ("from", options.from),
            ("candidate", options.candidate),
        ] {
            if let Some(value) = value {
                args.flags.insert(flag.into(), vec![value]);
            }
        }
        if !options.exclude.is_empty() {
            args.flags.insert("exclude".into(), options.exclude);
        }
        args.words.extend(self.source);
        if matches!(command, Command::Validate) {
            if !options.components.is_empty() {
                args.flags.insert("select".into(), options.components);
            }
        } else {
            args.words.extend(options.components);
        }
        args
    }
}
