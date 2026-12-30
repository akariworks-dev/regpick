use super::{Packages, valid};
use crate::error::{Error, ErrorCode, Result};
use crate::inputs::Inputs;
use crate::invocation::Invocation;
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

pub(crate) fn reserved_manager(name: &str) -> bool {
    name == "auto" || MANAGERS.iter().any(|(manager, _)| name == *manager)
}

#[derive(Debug)]
pub enum Execution {
    None,
    Offline,
    Install {
        manager: String,
        commands: Vec<PackageCommand>,
    },
}

impl Execution {
    pub fn commands(&self) -> &[PackageCommand] {
        match self {
            Self::Install { commands, .. } => commands,
            Self::None | Self::Offline => &[],
        }
    }
}

// V1 requires the empty commands array even when no manager can run.
impl Serialize for Execution {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let (kind, manager) = match self {
            Self::None => ("none", None),
            Self::Offline => ("offline", None),
            Self::Install { manager, .. } => ("install", Some(manager)),
        };
        let mut item = s.serialize_struct("Execution", 2 + usize::from(manager.is_some()))?;
        item.serialize_field("kind", kind)?;
        if let Some(manager) = manager {
            item.serialize_field("manager", manager)?;
        }
        item.serialize_field("commands", self.commands())?;
        item.end()
    }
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
    args: &Invocation,
    inputs: &mut Inputs,
    plan: &Packages,
    targets: &[Target],
    configured: &str,
    plugins: &mut crate::plugins::Plugins,
) -> Result<Execution> {
    if args.no_install {
        validate_targets(&args.root, targets)?;
    }
    if args.no_install || plan.all().next().is_none() {
        return Ok(Execution::None);
    }
    for (_, files) in MANAGERS {
        for file in files {
            let path = args.root.join(file);
            if inputs.exists(&path)? {
                inputs.read(&path)?;
            }
        }
    }
    if args.offline {
        return Ok(Execution::Offline);
    }
    if !plan.all().all(valid) {
        return Err(Error::new(
            ErrorCode::InstallError,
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
            ErrorCode::InstallError,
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
    Ok(Execution::Install {
        manager: manager.into(),
        commands,
    })
}
