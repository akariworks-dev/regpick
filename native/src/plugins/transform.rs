//! Batch IPC by both file count and byte size. The host still invokes
//! transforms in dependency, file, then configuration order. It sends back
//! the final text only when it changed, plus one bit per invocation.
use super::{Plugins, error};
use crate::error::Result;
use crate::hash::digest;
use crate::plan::change::{Change, File};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize)]
struct Input<'a> {
    path: &'a str,
    component: &'a str,
    content: &'a str,
}

#[derive(Serialize)]
struct Batch<'a> {
    method: &'static str,
    slots: &'a [usize],
    files: Vec<Input<'a>>,
}

#[derive(Deserialize)]
struct Output {
    content: Option<String>,
    changed: Vec<bool>,
}

impl Plugins {
    pub fn has_transforms(&self) -> bool {
        !self.transforms.is_empty()
    }

    pub fn transform(&mut self, files: &mut IndexMap<String, Vec<File>>) -> Result<()> {
        if !self.has_transforms() {
            return Ok(());
        }
        let slots: Vec<_> = self
            .transforms
            .iter()
            .map(|&i| self.definitions[i].slot)
            .collect();
        let mut batch = Vec::new();
        let mut bytes = 0;
        for (component, group) in files {
            for file in group {
                if !batch.is_empty()
                    && (batch.len() >= 128 || bytes + file.content.len() > 1024 * 1024)
                {
                    self.batch(&slots, &mut batch)?;
                    batch.clear();
                    bytes = 0;
                }
                bytes += file.content.len();
                batch.push((component.as_str(), file));
            }
        }
        if !batch.is_empty() {
            self.batch(&slots, &mut batch)?;
        }
        Ok(())
    }

    fn batch(&mut self, slots: &[usize], batch: &mut [(&str, &mut File)]) -> Result<()> {
        let invalid = || error("Unexpected file transform response.");
        let request = Batch {
            method: "transform",
            slots,
            files: batch
                .iter()
                .map(|(component, file)| Input {
                    path: &file.path,
                    component,
                    content: &file.content,
                })
                .collect(),
        };
        let results: Vec<Output> = self.host.as_mut().ok_or_else(invalid)?.call(&request)?;
        if results.len() != batch.len() {
            return Err(invalid());
        }
        for ((_, file), output) in batch.iter_mut().zip(results) {
            if output.changed.len() != slots.len() {
                return Err(invalid());
            }
            file.transforms = output.changed;
            if let Some(content) = output.content {
                file.incoming = digest(content.as_bytes());
                file.content = content.into();
            }
        }
        Ok(())
    }

    pub fn uses(&self, change: &Change) -> Vec<Value> {
        let mut plugins = Vec::new();
        if let Some(i) = change.item.origin.provider {
            plugins.push(self.definitions[i].identity());
        }
        for (i, target) in &change.item.resource_origins {
            let mut identity = self.definitions[*i].identity();
            identity["target"] = target.clone();
            plugins.push(identity);
        }
        for file in &change.files {
            for (&i, &changed) in self.transforms.iter().zip(&file.transforms) {
                let mut identity = self.definitions[i].identity();
                identity["path"] = file.path.clone().into();
                identity["changed"] = changed.into();
                plugins.push(identity);
            }
        }
        plugins
    }
}
