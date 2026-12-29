//! Build the same command inputs from SDK values without parsing argv.
//! A name or path can never inject a flag. The selector for a write is
//! deliberately absent, including for add, track, update and remove.
use super::{Command, Invocation};
use crate::error::{Error, Result};
use crate::extensions::Extensions;
use crate::plan::project::{self, Operation, Plan, ProjectPlan, ProjectReceipt, Write};
use crate::{inspect, plan, registry};
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Read {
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
pub enum Typecheck {
    Default(bool),
    Project(String),
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Options {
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
pub struct Query {
    pub command: Read,
    pub source: Option<String>,
    pub options: Options,
}

impl Query {
    pub(crate) fn arguments(self, project: &Project) -> Invocation {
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
            root: project.root.clone(),
            extensions: project.extensions,
            command,
            machine: true,
            preview: command.previewable(),
            words,
            select,
            exclude: names(options.exclude),
            offline: project.offline,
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

/// Reusable, synchronous API. Every operation observes the current files.
/// Opening a project never runs extensions or writes project state.
/// Call from a synchronous thread or a blocking worker such as Tokio's
/// `spawn_blocking`. I/O uses an internal current-thread runtime.
/// Use [`crate::runtime::Cancellation::scope`] to cancel one operation.
pub struct Project {
    pub(crate) root: PathBuf,
    offline: bool,
    extensions: Extensions,
}

impl Project {
    pub fn open(root: impl AsRef<std::path::Path>, offline: bool) -> Result<Self> {
        let root = crate::paths::canonical(root.as_ref())?;
        if !root.is_dir() {
            return Err(Error::validation("Expected a project directory."));
        }
        Ok(Self {
            root,
            offline,
            extensions: Extensions::default(),
        })
    }

    pub fn with_extensions(mut self, extensions: Extensions) -> Self {
        self.extensions = extensions;
        self
    }

    pub fn query(&self, query: Query) -> Result<Value> {
        crate::runtime::check()?;
        let command = query.command;
        let args = query.arguments(self);
        match command {
            Read::Status | Read::Doctor => inspect::inspect(&args),
            Read::List => registry::list(&args),
            Read::Validate => registry::validate::validate(&args),
            Read::Track => plan::track::run(&args),
            Read::Remove => plan::remove::preview(&args),
            Read::Add | Read::Update => plan::workflow::run(&args),
        }
    }

    pub fn plan(&self, plan: Plan) -> Result<ProjectPlan> {
        crate::runtime::check()?;
        project::read(self, plan)
    }

    pub fn conflicts(&self, operation: Operation) -> Result<Value> {
        crate::runtime::check()?;
        project::conflicts(self, operation)
    }

    pub fn apply(&self, submission: Write) -> Result<ProjectReceipt> {
        crate::runtime::check()?;
        project::write(self, submission)
    }
}
