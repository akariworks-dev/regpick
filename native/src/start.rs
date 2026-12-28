//! The menu produces normal command arguments. Untrusted input follows
//! the -- separator, so a registry named "--yes" cannot authorize writes.
use crate::error::{Error, Result};
use crate::paths::LOCKFILE;
use crate::prompt::{guided, input, select};
use crate::selection::qualified;
use std::borrow::Cow;
use std::path::Path;

pub fn menu(args: &[String]) -> Result<Cow<'_, [String]>> {
    let direct = match args {
        [] => None,
        [arg] if matches!(arg.as_str(), "add" | "track") => Some(arg.as_str()),
        _ => return Ok(Cow::Borrowed(args)),
    };
    if !guided() {
        return Ok(Cow::Borrowed(args));
    }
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
        }
        choices.extend([
            ("add", "Install components", ""),
            ("track", "Review and track existing files", ""),
        ]);
        if catalog {
            choices.push(("validate", "Validate ./registry.json", ""));
        }
        choices.extend([
            (
                "init",
                "Create a Regpick config",
                "optional, separate from shadcn",
            ),
            ("help", "Show all commands", ""),
        ]);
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
        "doctor" => vec!["doctor".into(), "--bases".into()],
        "validate" => vec!["validate".into(), "./registry.json".into()],
        "add" | "track" => source(action, catalog, shadcn)?,
        _ => vec![action.into()],
    };
    Ok(Cow::Owned(command))
}

fn source(action: &str, catalog: bool, shadcn: bool) -> Result<Vec<String>> {
    let mut choices = Vec::new();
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
        "catalog" => "./registry.json".into(),
        "local" => input("Registry path")?,
        "shadcn" if !shadcn => {
            return Err(Error::validation(
                "Set up shadcn in your app first (npx shadcn@latest init). Regpick init only creates Regpick configuration.",
            ));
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
