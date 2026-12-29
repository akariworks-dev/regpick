//! Executable extensions live in a single per-command Node process. Only
//! Rust reads module bytes, records their identity and owns project writes.
mod definition;
pub mod fixtures;
mod manager;
mod registry;
mod transform;
use crate::error::{Error, Result};
use crate::extensions::{Extensions, Host};
use crate::inputs::{Inputs, Module};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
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
#[serde(rename_all = "camelCase", try_from = "definition::Descriptor")]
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
    extensions: Extensions,
    host: Option<Host>,
    definitions: Vec<Definition>,
    transforms: Vec<usize>,
    sources: HashMap<String, usize>,
    resources: HashMap<String, usize>,
}

fn error(message: impl Into<String>) -> Error {
    Error::new("PluginError", message)
}

impl Plugins {
    pub fn new(extensions: Extensions) -> Self {
        Self {
            extensions,
            ..Self::default()
        }
    }
    fn host(&mut self, root: &Path) -> Result<&mut Host> {
        if self.host.is_none() {
            self.host = Some(self.extensions.start(root)?);
        }
        Ok(self.host.as_mut().expect("started adapter"))
    }

    pub fn configuration(&mut self, root: &Path, file: &Path, bytes: &[u8]) -> Result<Value> {
        let cwd = file.parent().unwrap_or(root);
        let value:Value=self.host(root)?.call(&json!({"method":"config","cwd":cwd,"filename":file,"source":String::from_utf8_lossy(bytes),"specifier":file}))?;
        definition::validate_inline(file, &value)?;
        Ok(value)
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
        let value:Value=host.call(&json!({"method":"plugin","cwd":root,"filename":file,"source":String::from_utf8_lossy(&bytes),"specifier":specifier}))?;
        definition::from_module(value, specifier)
    }

    pub fn load(
        &mut self,
        root: &Path,
        inputs: &mut Inputs,
        references: Vec<Reference>,
    ) -> Result<()> {
        let mut names = HashSet::new();
        for reference in references {
            let plugin = match reference {
                Reference::Module(name) => self.module(root, inputs, &name)?,
                Reference::Inline(definition) => definition,
            };
            if let Some(scheme) = &plugin.scheme
                && self
                    .sources
                    .insert(scheme.clone(), self.definitions.len())
                    .is_some()
            {
                return Err(error(format!("Duplicate source scheme: {scheme}")));
            }
            if !names.insert(plugin.name.clone()) {
                return Err(error(format!("Duplicate extension: {}", plugin.name)));
            }
            if plugin.kind == Kind::Resource {
                self.resources
                    .insert(plugin.name.clone(), self.definitions.len());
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

    /// Keep the reviewed descriptors for approval and provenance, but do
    /// not keep project code running while waiting for consent or writing.
    pub fn finish(&mut self) {
        self.host = None;
    }

    pub fn used(
        &self,
        changes: &[crate::plan::change::Change],
    ) -> impl Iterator<Item = &Definition> {
        let mut used = HashSet::new();
        for change in changes {
            used.extend(change.item.origin.provider);
            used.extend(change.item.resource_origins.iter().map(|(i, _)| *i));
        }
        if changes.iter().any(|c| !c.files.is_empty()) {
            used.extend(self.transforms.iter().copied());
        }
        self.definitions
            .iter()
            .enumerate()
            .filter_map(move |(i, p)| used.contains(&i).then_some(p))
    }

    pub fn definitions(&self) -> &[Definition] {
        &self.definitions
    }
}

pub fn modules_match(root: &Path, extensions: Extensions, modules: &[Module]) -> Result<bool> {
    extensions
        .start(root)?
        .call(&json!({"method":"modules","cwd":root,"modules":modules}))
}
