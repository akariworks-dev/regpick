use crate::error::{Error, Result};
use crate::prompt;
use regpick_core::invocation::Invocation;

fn choose(args: &Invocation, guided: bool) -> Result<(&str, String)> {
    let invalid = || {
        Error::validation(
            "Use regpick create registry <name> or regpick create plugin <name> --type source|transform|resource. Run regpick help create.",
        )
    };
    let kind = args.words.first().map(String::as_str);
    let name = args.words.get(1);
    let plugin = args.template.as_deref();
    if args.words.len() > 2
        || name.is_some_and(|s| s.trim().is_empty())
        || kind.is_some_and(|k| !matches!(k, "registry" | "plugin"))
        || plugin.is_some_and(|s| {
            kind != Some("plugin") || !matches!(s, "source" | "transform" | "resource")
        })
        || !guided && (name.is_none() || kind == Some("plugin") && plugin.is_none())
    {
        return Err(invalid());
    }
    let kind = match kind {
        Some(k) => k,
        None => prompt::select(
            "What would you like to create?",
            &[
                (
                    "registry",
                    "Registry",
                    "A manifest and a TypeScript utility",
                ),
                ("plugin", "Plugin", "An extension with a test and demo"),
            ],
        )?,
    };
    let template = match (kind, plugin) {
        ("registry", _) => "registry",
        (_, Some(t)) => t,
        _ => prompt::select(
            "Choose a plugin template",
            &[
                (
                    "source",
                    "Source",
                    "Load a registry from a custom URL scheme",
                ),
                (
                    "transform",
                    "Transform",
                    "Modify TypeScript files before installation",
                ),
                ("resource", "Resource", "Declare shared CSS and JSON values"),
            ],
        )?,
    };
    let name = match name {
        Some(name) => name.clone(),
        None => prompt::input_or("New project directory", &format!("my-{template}"))?
            .trim()
            .to_owned(),
    };
    Ok((template, name))
}

pub fn run(args: &Invocation) -> Result<String> {
    let (kind, name) = choose(args, args.guided && !args.approved)?;
    regpick_core::commands::create(args, kind, &name)?;
    if args.preview {
        return Ok("Preview only. No files written.\n".into());
    }
    Ok(format!(
        "Created {name}.\nNext steps from the project parent directory\n  cd {name}\n  npm install\n  npm test\n  npm run preview\n"
    ))
}
