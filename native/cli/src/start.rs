//! The menu produces normal command arguments. Untrusted input follows
//! the -- separator, so a registry named "--yes" cannot authorize writes.
use crate::output;
mod tracking;
use crate::error::{Error, Result};
use crate::prompt::{guided, input, select};
use regpick_core::LOCKFILE;
use regpick_core::commands::qualified;
use regpick_core::invocation::Invocation;
use std::path::Path;

pub fn command(args: &[String]) -> Result<Option<Invocation>> {
    if !guided() {
        return crate::cli::parse(args).map(Some);
    }
    let direct = match args {
        [] => None,
        [arg] if matches!(arg.as_str(), "add" | "track") => Some(arg.as_str()),
        _ => return crate::cli::parse(args).map(Some),
    };
    let choice = menu(direct)?;
    let selection = crate::cli::parse(&choice)?;
    if selection.command == regpick_core::invocation::Command::Track {
        tracking::guide(selection)
    } else {
        Ok(Some(selection))
    }
}

fn menu(direct: Option<&str>) -> Result<Vec<String>> {
    let project = Path::new(LOCKFILE).exists();
    let catalog = Path::new("registry.json").exists();
    let shadcn = Path::new("components.json").exists();
    let action = if let Some(action) = direct {
        action
    } else {
        let mut choices = Vec::new();
        if project {
            choices.extend([
                ("status", "Check local files", ""),
                ("update", "Review and apply updates", ""),
                ("preview-update", "Preview updates and merges", "read only"),
                ("doctor", "Check project health and originals", ""),
            ]);
        } else {
            choices.push(("demo", "Try an offline demo", "temporary project"));
        }
        choices.extend([
            ("add", "Install components", ""),
            ("track", "Review and track existing files", ""),
        ]);
        if catalog {
            choices.push(("validate", "Validate ./registry.json", ""));
        }
        choices.extend([
            ("create", "Create a registry or plugin", ""),
            ("pack", "Learn how to build a registry", ""),
            ("settings", "Manage settings and registry aliases", ""),
            (
                "init",
                "Create a Regpick config",
                "optional, separate from shadcn",
            ),
        ]);
        if project {
            choices.push(("demo", "Try an offline demo", ""));
        }
        choices.push(("help", "Show all commands", ""));
        select(
            if project {
                "Regpick lockfile found. What would you like to do?"
            } else {
                "Get started with Regpick"
            },
            &choices,
        )?
    };
    let command = match action {
        "preview-update" => vec![
            "preview".into(),
            "update".into(),
            "--merge".into(),
            "--diff".into(),
        ],
        "settings" => settings()?,
        "pack" => vec!["help".into(), "pack".into()],
        "doctor" => vec!["doctor".into(), "--bases".into()],
        "validate" => vec!["validate".into(), "./registry.json".into()],
        "add" | "track" => source(action, catalog, shadcn)?,
        _ => vec![action.into()],
    };
    Ok(command)
}

fn source(action: &str, catalog: bool, shadcn: bool) -> Result<Vec<String>> {
    let mut choices = Vec::new();
    if action == "track" && shadcn {
        choices.push((
            "scan",
            "Find shadcn files in the configured UI directory",
            "",
        ));
    }
    if catalog {
        choices.push(("catalog", "./registry.json", ""));
    }
    choices.extend([
        ("local", "Local directory or JSON file", ""),
        ("url", "Registry URL or configured alias", ""),
        (
            "shadcn",
            "shadcn component",
            if shadcn {
                "components.json found"
            } else {
                "requires components.json"
            },
        ),
    ]);
    let kind = select("Choose a registry source", &choices)?;
    let source = match kind {
        "scan" => return tracking::choose_ui(),
        "catalog" => "./registry.json".into(),
        "local" => input("Registry path")?,
        "shadcn" if !shadcn => {
            output::line!(
                "Set up shadcn in your app first (npx shadcn@latest init). Regpick init only creates Regpick configuration."
            );
            return Ok(vec!["help".into(), "start".into()]);
        }
        "shadcn" => input("Component name (button or @team/button)")?,
        _ => input("Registry URL or alias")?,
    };
    let source = source.trim();
    if source.is_empty() {
        return Err(Error::validation(
            "Enter a registry source or try regpick demo.",
        ));
    }
    let target = if kind == "shadcn" && !source.starts_with('@') {
        format!("@shadcn/{source}")
    } else {
        source.to_owned()
    };
    if action == "track" {
        let names = qualified(&target).is_none();
        let mut args = vec!["preview".into(), "track".into(), "--".into(), target];
        if names {
            let input = input("Component names, separated by spaces")?;
            if input.trim().is_empty() {
                return Err(Error::validation("Enter at least one component name."));
            }
            args.extend(input.split_whitespace().map(str::to_owned));
        }
        return Ok(args);
    }
    let flag = select(
        "How should Regpick handle the installation?",
        &[
            ("--diff", "Preview changes only", ""),
            (
                "--save-base",
                "Install and save private originals for merges",
                "",
            ),
            (
                "--portable",
                "Install with shared originals in .regpick/bases",
                "",
            ),
            (
                "--no-save-base",
                "Install without new private originals",
                "",
            ),
        ],
    )?;
    Ok(vec![action.into(), flag.into(), "--".into(), target])
}

fn settings() -> Result<Vec<String>> {
    let op = select(
        "Project settings",
        &[
            ("config", "Show effective configuration", ""),
            ("registry", "List registry aliases", ""),
            ("add", "Add a registry alias", ""),
            ("set", "Change a registry alias", ""),
            ("remove", "Remove a registry alias", ""),
            ("edit", "Change an install setting", ""),
        ],
    )?;
    match op {
        "config" | "registry" => Ok(vec![op.into()]),
        "edit" => {
            let labels = [
                "Package manager",
                "Existing file policy",
                "Prefer manifest targets",
            ];
            let keys = regpick_core::commands::SETTINGS;
            let choices = keys
                .iter()
                .zip(labels)
                .enumerate()
                .map(|(i, (_, label))| (i, label, ""))
                .collect::<Vec<_>>();
            let (key, options) = keys[select("Setting", &choices)?];
            let mut rows = options.iter().map(|&s| (s, s, "")).collect::<Vec<_>>();
            rows.push(("unset", "Remove local override", ""));
            let value = select(key, &rows)?;
            Ok(if value == "unset" {
                vec!["config".into(), "unset".into(), key.into()]
            } else {
                vec!["config".into(), "set".into(), key.into(), value.into()]
            })
        }
        _ => {
            let alias = input("Registry alias")?;
            let mut args = vec![
                "registry".into(),
                op.into(),
                "--".into(),
                alias.trim().into(),
            ];
            if op != "remove" {
                args.push(input("Registry path or URL")?.trim().into());
            }
            Ok(args)
        }
    }
}
