//! Low-level command adapter for interactive applications. For a read-only
//! API or a reviewed write use [`crate::Project`]. This module never parses
//! shell arguments. Command adapters supply a canonical [`crate::project_root`].
use crate::error::{Error, Result};
use serde_json::Value;

pub use crate::config::settings::{SETTINGS, Settings};
pub use crate::history::candidates;
pub use crate::invocation::{Command, Invocation};
pub use crate::registry::shadcn::{Discovery, discover};
pub use crate::selection::{SHADCN, identifier, namespace, qualified};

/// Dispatch from the command itself. Callers cannot route a read request
/// to an independently selected writer.
pub fn run(args: &Invocation) -> Result<Value> {
    args.validate()?;
    match args.command {
        Command::Validate => crate::registry::validate::validate(args),
        Command::List => crate::registry::list(args),
        Command::Pack => crate::pack::pack(args),
        Command::Cache => crate::cache::run(args),
        Command::Init => crate::config::init(args),
        Command::Add | Command::Update | Command::Conflicts => crate::plan::workflow::run(args),
        Command::Track => crate::plan::track::run(args),
        Command::Remove => crate::plan::remove::run(args),
        Command::Status | Command::Doctor => crate::inspect::inspect(args),
        _ => Err(Error::validation(
            "Expected a project command with a report.",
        )),
    }
}

/// Execute a configuration or registry settings command.
pub fn settings(args: &Invocation) -> Result<Settings> {
    args.validate()?;
    if !matches!(args.command, Command::Config | Command::Registry) {
        return Err(Error::validation("Expected a settings command."));
    }
    crate::config::settings::run(args)
}

/// Create a starter after the adapter has selected a template and name.
pub fn create(args: &Invocation, kind: &str, name: &str) -> Result<()> {
    args.validate()?;
    if args.command != Command::Create {
        return Err(Error::validation("Expected a create command."));
    }
    crate::create::run(args, kind, name)
}

/// Collect a release candidate's evidence. The caller chooses how to render
/// the report and whether a failed evaluation affects its exit status.
pub fn review(args: &Invocation) -> Result<crate::review::ReadinessEvaluation> {
    args.validate()?;
    if args.command != Command::Review {
        return Err(Error::validation("Expected a review command."));
    }
    crate::review::run(args)
}
