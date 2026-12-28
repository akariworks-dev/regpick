use super::{Packages, valid};
use crate::cli::Args;
use crate::error::{Error, Result};
use crate::inputs::Inputs;
use crate::transaction::{Mutation, PackageCommand, Target};
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

const MANAGERS: [(&str, &[&str]); 4] = [
    ("npm", &["package-lock.json"]),
    ("yarn", &["yarn.lock"]),
    ("pnpm", &["pnpm-lock.yaml"]),
    ("bun", &["bun.lockb", "bun.lock"]),
];

#[derive(Debug, Serialize)]
pub struct Execution {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manager: Option<String>,
    pub commands: Vec<PackageCommand>,
}

fn package_path(path: &str) -> bool {
    path.split(['/', '\\']).any(|s| {
        ["node_modules", "package.json", "npm-shrinkwrap.json"]
            .into_iter()
            .chain(MANAGERS.iter().flat_map(|(_, files)| files.iter().copied()))
            .any(|file| s.eq_ignore_ascii_case(file))
    })
}

pub fn validate_targets(root: &Path, targets: &[Target]) -> Result<()> {
    for t in targets {
        let path = t.resolved.strip_prefix(root).unwrap_or(&t.resolved);
        if matches!(t.mutation, Mutation::Write(_))
            && (package_path(&t.path) || package_path(&path.to_string_lossy()))
        {
            return Err(Error::validation(format!(
                "Cannot write package files with --no-install: {}",
                t.path
            )));
        }
    }
    Ok(())
}

pub fn prepare(
    args: &Args,
    inputs: &mut Inputs,
    plan: &Packages,
    targets: &[Target],
    configured: &str,
    plugins: &mut crate::plugins::Plugins,
) -> Result<Execution> {
    if args.has("no-install") {
        validate_targets(&args.root, targets)?;
    }
    if args.has("no-install") || plan.all().next().is_none() {
        return Ok(Execution {
            kind: "none",
            manager: None,
            commands: vec![],
        });
    }
    for (_, files) in MANAGERS {
        for file in files {
            let path = args.root.join(file);
            if inputs.exists(&path)? {
                inputs.read(&path)?;
            }
        }
    }
    if args.has("offline") {
        return Ok(Execution {
            kind: "offline",
            manager: None,
            commands: vec![],
        });
    }
    if !plan.all().all(valid) {
        return Err(Error::new(
            "InstallError",
            "Invalid dependency specification in registry",
        ));
    }
    let mut manager = configured;
    let planned = if manager == "auto" {
        targets
            .iter()
            .filter(|t| matches!(t.mutation, Mutation::Write(_)))
            .flat_map(|t| [t.resolved.clone(), args.root.join(&t.path)])
            .collect::<HashSet<_>>()
    } else {
        HashSet::new()
    };
    if let Some(manager) = plugins.manager(&args.root, inputs, configured, &planned)? {
        return manager.build(plan);
    }
    if manager == "auto" {
        manager = "npm";
        'outer: for (name, files) in MANAGERS {
            for file in files {
                let path = args.root.join(file);
                if inputs.probe(&path)? || planned.contains(&path) {
                    manager = name;
                    break 'outer;
                }
            }
        }
    }
    if !MANAGERS.iter().any(|(name, _)| *name == manager) {
        return Err(Error::new(
            "InstallError",
            format!("Package manager plugin not found for {manager}"),
        ));
    }
    let mut commands = vec![];
    for (dev, packages) in [(false, &plan.dependencies), (true, &plan.dev_dependencies)] {
        if packages.is_empty() {
            continue;
        }
        let mut args = vec![if manager == "npm" {
            "install".into()
        } else {
            "add".into()
        }];
        if dev {
            args.push("-D".into());
        }
        args.extend_from_slice(packages);
        commands.push(PackageCommand {
            command: manager.into(),
            args,
        });
    }
    Ok(Execution {
        kind: "install",
        manager: Some(manager.into()),
        commands,
    })
}
