//! Run detection once against the planned writes. Capture the underlying
//! filesystem probes separately, so a later change invalidates approval.
use super::{Definition, Kind, Plugins, error};
use crate::error::{Error, Result};
use crate::host::Host;
use crate::inputs::Inputs;
use crate::packages::{Execution, Packages};
use crate::transaction::PackageCommand;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub struct Manager<'a> {
    definition: &'a Definition,
    host: &'a mut Host,
}

#[derive(Serialize)]
struct Detect<'a> {
    method: &'static str,
    slots: Vec<usize>,
    cwd: &'a Path,
    writes: &'a HashSet<PathBuf>,
}

#[derive(Deserialize)]
struct Detection {
    slot: Option<usize>,
    probes: Vec<(PathBuf, bool)>,
}

impl Plugins {
    pub fn manager(
        &mut self,
        root: &Path,
        inputs: &mut Inputs,
        configured: &str,
        writes: &HashSet<PathBuf>,
    ) -> Result<Option<Manager<'_>>> {
        let managers = self
            .definitions
            .iter()
            .filter(|p| p.kind == Kind::PackageManager);
        let definition = if configured == "auto" {
            let slots: Vec<_> = managers.clone().map(|p| p.slot).collect();
            if slots.is_empty() {
                return Ok(None);
            }
            let detection: Detection =
                self.host
                    .as_mut()
                    .expect("registered managers")
                    .call(&Detect {
                        method: "detect",
                        slots,
                        cwd: root,
                        writes,
                    })?;
            for (file, exists) in detection.probes {
                if inputs.probe(&file)? != exists {
                    return Err(Error::validation(
                        "Project inputs changed while planning. Retry the command.",
                    ));
                }
            }
            let Some(slot) = detection.slot else {
                return Ok(None);
            };
            managers
                .into_iter()
                .find(|p| p.slot == slot)
                .ok_or_else(|| error("Unknown package manager result."))?
        } else {
            let Some(manager) = managers.into_iter().find(|p| p.name == configured) else {
                return Ok(None);
            };
            manager
        };
        Ok(Some(Manager {
            definition,
            host: self.host.as_mut().expect("registered manager"),
        }))
    }
}

impl Manager<'_> {
    pub fn build(self, plan: &Packages) -> Result<Execution> {
        let name = &self.definition.name;
        let invalid = || {
            Error::new(
                "InstallError",
                format!("Cannot prepare installation commands for {name}"),
            )
        };
        let response: Value = self
            .host
            .call(&json!({"method":"commands","slot":self.definition.slot,
            "dependencies":plan.dependencies,"devDependencies":plan.dev_dependencies}))?;
        let commands: Vec<PackageCommand> =
            serde_json::from_value(response).map_err(|_| invalid())?;
        if commands.is_empty()
            || commands.iter().any(|c| {
                c.command.is_empty()
                    || c.command.trim() != c.command
                    || c.command.contains('\0')
                    || c.args.iter().any(|a| a.contains('\0'))
            })
        {
            return Err(invalid());
        }
        Ok(Execution {
            kind: "install",
            manager: Some(name.clone()),
            commands,
        })
    }
}
