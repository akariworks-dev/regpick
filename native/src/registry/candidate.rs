//! One immutable, self-contained publication artifact. A candidate may never
//! contribute a URL, reference or an apply-time plan identifier.
use super::{Item, Manifest, Origin, entries, error};
use crate::error::{Error, Result};
use crate::hash::hash;
use crate::json::unique;
use crate::paths::{local_source, metadata, read_regular};
use indexmap::IndexMap;
use path_clean::PathClean;
use serde_json::Value;
use std::path::Path;

pub struct Candidate {
    pub id: String,
    pub scope: Option<String>,
    pub items: IndexMap<String, Value>,
}

fn wrong_scope() -> Error {
    error("The packed shadcn build targets a different registry. Check --registry.")
}

impl Candidate {
    pub fn read(root: &Path, input: &str) -> Result<Self> {
        if !input.ends_with(".json") || !local_source(input) || input.starts_with("file://") {
            return Err(Error::validation("--candidate requires a local JSON file."));
        }
        let file = root.join(input).clean();
        let regular = || Error::validation("Expected a regular local --candidate file.");
        if !metadata(&file)?.is_some_and(|m| m.is_file()) {
            return Err(regular());
        }
        let bytes = read_regular(&file)?.ok_or_else(regular)?;
        let invalid = || error("Expected a valid JSON registry candidate.");
        let raw =
            unique(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).map_err(|_| invalid())?;
        let scope = raw
            .get("regpickRegistry")
            .filter(|_| raw.get("items").is_some())
            .map(|s| s.as_str().map(String::from).ok_or_else(wrong_scope))
            .transpose()?;
        let mut items = IndexMap::new();
        for entry in entries(raw).map_err(|_| invalid())? {
            let Some(name) = entry["name"].as_str().filter(|s| {
                !s.trim().is_empty()
                    && entry["files"].as_array().is_some_and(|files| {
                        files
                            .iter()
                            .all(|f| f["content"].is_string() && f.get("url").is_none())
                    })
            }) else {
                return Err(error(
                    "Use a self-contained candidate with named items and inline file content. Index references are unsupported.",
                ));
            };
            if items.contains_key(name) {
                return Err(error(format!("Duplicate registry candidate item {name}.")));
            }
            items.insert(name.to_owned(), entry);
        }
        if items.is_empty() {
            return Err(error("The candidate has no registry items."));
        }
        Ok(Self {
            id: hash(bytes),
            scope,
            items,
        })
    }

    pub fn check(&self, registry: &str) -> Result<()> {
        if self.scope.as_deref().is_some_and(|s| s != registry) {
            return Err(wrong_scope());
        }
        Ok(())
    }

    pub fn manifest(self, source: &str, plugins: &mut crate::plugins::Plugins) -> Result<Manifest> {
        let mut manifest = Manifest {
            source: source.into(),
            items: IndexMap::with_capacity(self.items.len()),
        };
        let origin = Origin {
            adapter: "candidate".into(),
            provider: None,
            source: source.into(),
        };
        for raw in self.items.into_values() {
            let item = Item::parse(raw, origin.clone())
                .map_err(|e| error(format!("Invalid item in {source}: {}", e.message)))?;
            manifest.insert(item)?;
        }
        plugins.resolve(&mut manifest)?;
        Ok(manifest)
    }
}
