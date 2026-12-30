//! Resolve public names to v5 storage keys before contacting any registry.
use crate::config::Config;
use crate::error::{Error, Result};
use crate::paths::source_id;
use crate::state::{Record, State};
use indexmap::IndexSet;
use path_clean::PathClean;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub const SHADCN: &str = "components://shadcn";

pub fn identifier(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

pub fn namespace(s: &str) -> bool {
    s.strip_prefix('@').is_some_and(identifier)
}

pub fn qualified(name: &str) -> Option<(&str, &str)> {
    name.split_once('/')
        .filter(|(scope, item)| namespace(scope) && identifier(item))
}

fn short(record: &Record) -> Option<&str> {
    (record.source.as_deref() == Some(SHADCN))
        .then(|| qualified(&record.name))
        .flatten()
        .map(|(_, n)| n)
}

pub fn unresolved<'a>(names: impl IntoIterator<Item = &'a str>) -> Result<()> {
    let names: IndexSet<_> = names.into_iter().collect();
    if names.is_empty() {
        return Ok(());
    }
    let unknown: Vec<_> = names
        .iter()
        .map(|n| json!({"name":n,"source":null}))
        .collect();
    let quoted = names
        .iter()
        .map(|n| json!(n).to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Err(Error::validation(format!("Missing registry source for {quoted}. Restore the original ownership records from a verified checkpoint before retrying."))
        .details(json!({"unverifiedComponents":unknown})))
}

pub struct Filter<'a> {
    pub registry: Option<&'a str>,
    pub names: &'a [String],
    pub exclude: &'a [String],
}

/// An absolute path may start with a second spelling of the project root.
/// Only rebase that prefix. Symlinks *inside* the project identify distinct
/// registries, and the manifest need not still exist for a removal.
fn registry_id(root: &Path, registry: &str, state: &State, config: &Config) -> Result<String> {
    let id = source_id(root, config.source(registry))?;
    let path = Path::new(registry);
    if !path.is_absolute() || config.registry.sources.contains_key(registry) {
        return Ok(id);
    }
    let path = path.clean();
    if path.starts_with(root) {
        return Ok(id);
    }
    // A source recorded with this exact spelling takes precedence.
    for record in state.components.values() {
        if let Some(source) = &record.source
            && source_id(root, source)? == id
        {
            return Ok(id);
        }
    }
    for prefix in path.ancestors().take_while(|p| p.parent().is_some()) {
        if crate::paths::canonical(prefix).is_ok_and(|p| p == root) {
            let suffix = path.strip_prefix(prefix).expect("ancestor");
            let rebased = root.join(suffix);
            return source_id(root, config.source(&rebased.to_string_lossy()));
        }
    }
    Ok(id)
}

impl Filter<'_> {
    /// O(records + selection) expected time, preserving lockfile order.
    pub fn select(&self, root: &Path, state: &State, config: &Config) -> Result<IndexSet<String>> {
        let scope = self
            .registry
            .filter(|s| namespace(s) && !config.registry.sources.contains_key(*s));
        let id = self
            .registry
            .map(|r| registry_id(root, r, state, config))
            .transpose()?;
        let mut candidates = vec![];
        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut other_scopes = HashSet::new();
        for (key, record) in &state.components {
            if let Some(scope) = scope {
                if record.source.as_deref() != Some(SHADCN) {
                    continue;
                }
                let Some((group, _)) = qualified(&record.name) else {
                    continue;
                };
                if group != scope {
                    other_scopes.insert(record.name.as_str());
                    continue;
                }
            } else if let Some(id) = &id {
                let Some(source) = &record.source else {
                    continue;
                };
                if source_id(root, source)? != *id {
                    continue;
                }
            }
            candidates.push((key, record));
            *counts.entry(&record.name).or_default() += 1;
            if let Some(short) = short(record) {
                *counts.entry(short).or_default() += 1;
            }
        }
        if let Some(registry) = self.registry
            && candidates.is_empty()
        {
            return Err(Error::validation(format!(
                "No installed components from registry: {registry}."
            )));
        }
        let names: IndexSet<_> = self.names.iter().map(String::as_str).collect();
        let excluded: IndexSet<_> = self.exclude.iter().map(String::as_str).collect();
        let unknown = names
            .iter()
            .filter(|n| !counts.contains_key(**n))
            .chain(
                excluded
                    .iter()
                    .filter(|n| !counts.contains_key(**n) && !other_scopes.contains(**n)),
            )
            .copied()
            .collect::<Vec<_>>();
        if !unknown.is_empty() {
            return Err(Error::validation(format!(
                "Unknown installed components: {}.",
                unknown.join(", ")
            )));
        }
        let ambiguous = names
            .iter()
            .copied()
            .filter(|n| counts.get(n).copied().unwrap_or(0) > 1)
            .collect::<Vec<_>>();
        if !ambiguous.is_empty() {
            return Err(Error::validation(format!(
                "Multiple registries provide {}. Choose one with --registry.",
                ambiguous.join(", ")
            )));
        }
        let mut selected = IndexSet::new();
        let mut chosen = HashSet::new();
        for (key, record) in candidates {
            let matches = |selection: &IndexSet<&str>| {
                selection.contains(record.name.as_str())
                    || short(record).is_some_and(|n| selection.contains(n))
            };
            let keep = matches(&names);
            let skip = matches(&excluded);
            if keep && skip {
                return Err(Error::validation(format!(
                    "Cannot both update and exclude: {}.",
                    record.name
                )));
            }
            if (names.is_empty() || keep) && !skip {
                selected.insert(key.clone());
                chosen.insert(record.name.as_str());
            }
        }
        unresolved(
            state
                .components
                .values()
                .filter(|r| r.source.is_none() && chosen.contains(r.name.as_str()))
                .map(|r| r.name.as_str()),
        )?;
        Ok(selected)
    }
}
