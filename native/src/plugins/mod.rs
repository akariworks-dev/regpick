//! Executable extensions live in a single per-command Node process. Only
//! Rust reads module bytes, records their identity and owns project writes.
mod transform;
use crate::error::{Error, Result};
use crate::host::Host;
use crate::inputs::{Inputs, Module};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    Source,
    FileTransform,
    Resource,
    PackageManager,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Definition {
    #[serde(skip_serializing)]
    slot: usize,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub name: String,
    pub api_version: u8,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    scheme: Option<String>,
}

impl Definition {
    fn identity(&self) -> Value {
        json!({"type":self.kind,"apiVersion":self.api_version,"name":self.name,"version":self.version})
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Reference {
    Module(String),
    Inline(Definition),
}

#[derive(Default)]
pub struct Plugins {
    host: Option<Host>,
    definitions: Vec<Definition>,
    transforms: Vec<usize>,
}

fn error(message: impl Into<String>) -> Error {
    Error::new("PluginError", message)
}

impl Plugins {
    fn host(&mut self, root: &Path) -> Result<&mut Host> {
        if self.host.is_none() {
            self.host = Some(Host::start(root)?);
        }
        Ok(self.host.as_mut().expect("started adapter"))
    }

    pub fn configuration(&mut self, root: &Path, file: &Path, bytes: &[u8]) -> Result<Value> {
        let cwd = file.parent().unwrap_or(root);
        self.host(root)?.call(&json!({"method":"config","cwd":cwd,"filename":file,"source":String::from_utf8_lossy(bytes),"specifier":file}))
    }

    fn module(&mut self, root: &Path, inputs: &mut Inputs, specifier: &str) -> Result<Definition> {
        let host = self.host(root)?;
        let file = if Path::new(specifier).is_absolute() {
            PathBuf::from(specifier)
        } else {
            let file: PathBuf =
                host.call(&json!({"method":"resolve","cwd":root,"specifier":specifier}))?;
            inputs.modules.push(Module {
                specifier: specifier.into(),
                file: file.clone(),
            });
            file
        };
        let bytes = inputs
            .read(&file)
            .map_err(|_| error(format!("Failed to load plugin module: {specifier}")))?;
        host.call(&json!({"method":"plugin","cwd":root,"filename":file,"source":String::from_utf8_lossy(&bytes),"specifier":specifier}))
    }

    pub fn load(
        &mut self,
        root: &Path,
        inputs: &mut Inputs,
        references: Vec<Reference>,
    ) -> Result<()> {
        let mut names = HashSet::new();
        let mut schemes = HashSet::new();
        for reference in references {
            let plugin = match reference {
                Reference::Module(name) => self.module(root, inputs, &name)?,
                Reference::Inline(definition) => definition,
            };
            if let Some(scheme) = &plugin.scheme
                && !schemes.insert(scheme.clone())
            {
                return Err(error(format!("Duplicate source scheme: {scheme}")));
            }
            if !names.insert(plugin.name.clone()) {
                return Err(error(format!("Duplicate extension: {}", plugin.name)));
            }
            if plugin.kind == Kind::FileTransform {
                self.transforms.push(self.definitions.len());
            }
            self.definitions.push(plugin);
        }
        if self.definitions.is_empty() {
            self.host = None;
        }
        Ok(())
    }

    pub fn used(
        &self,
        changes: &[crate::plan::change::Change],
    ) -> impl Iterator<Item = &Definition> {
        let transformed = self.has_transforms() && changes.iter().any(|c| !c.files.is_empty());
        self.definitions
            .iter()
            .filter(move |p| p.kind == Kind::FileTransform && transformed)
    }

    pub fn definitions(&self) -> &[Definition] {
        &self.definitions
    }
}

pub fn modules_match(root: &Path, modules: &[Module]) -> Result<bool> {
    Host::start(root)?.call(&json!({"method":"modules","cwd":root,"modules":modules}))
}
