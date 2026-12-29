//! Link every origin to the change set before producing any plugin digest.
//! Only the explicit local projection may include names and paths.
use super::model::{Provenance, Revision};
use super::schema::{items, text};
use crate::hash;
use crate::selection::{SHADCN, qualified};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub fn plugin_id(name: &str) -> String {
    hash::json(&("regpick.plugin.v1", name))
}

struct Coverage<'a> {
    origins: &'a [Value],
    plugins: HashMap<&'a str, &'a Value>,
}

fn coverage(plan: &Value) -> Option<Coverage<'_>> {
    let origins = items(&plan["provenance"]);
    let scope = &plan["scope"];
    if origins.is_empty() || scope["components"] != origins.len() {
        return None;
    }
    let components = items(&plan["components"]);
    let mut changed = components
        .iter()
        .map(|c| {
            (
                (text(&c["source"]), text(&c["name"])),
                &c["availableVersion"],
            )
        })
        .collect::<HashMap<_, _>>();
    if changed.len() != components.len() {
        return None;
    }
    let mut seen = HashSet::new();
    let mut registries = HashSet::new();
    let mut plugins = HashMap::<&str, &Value>::new();
    for origin in origins {
        let source = text(&origin["source"]);
        let component = text(&origin["component"]);
        let key = (source, component);
        let version = (origin["changed"] == true).then_some(&origin["version"]);
        if !seen.insert(key) || changed.remove(&key) != version {
            return None;
        }
        let registry = if source == SHADCN {
            qualified(component).map_or(source, |p| p.0)
        } else {
            source
        };
        registries.insert(registry);
        for plugin in items(&origin["plugins"]) {
            let name = text(&plugin["name"]);
            if let Some(previous) = plugins.insert(name, plugin)
                && ["type", "apiVersion", "version"]
                    .iter()
                    .any(|k| plugin[*k] != previous[*k])
            {
                return None;
            }
        }
    }
    (changed.is_empty() && scope["registries"] == registries.len())
        .then_some(Coverage { origins, plugins })
}

pub(super) fn summarize(plan: &Value) -> Option<Provenance> {
    let mut plugins = coverage(plan)?
        .plugins
        .into_iter()
        .map(|(name, plugin)| {
            let id = plugin_id(name);
            let revision = hash::json(&(
                &id,
                &plugin["type"],
                &plugin["apiVersion"],
                &plugin["version"],
            ));
            Revision {
                id,
                revision: Some(revision),
            }
        })
        .collect::<Vec<_>>();
    plugins.sort_unstable_by(|a, b| a.id.cmp(&b.id));
    Some(Provenance {
        version: 1,
        plugins,
    })
}

fn select(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .map(|key| ((*key).to_owned(), value[*key].clone()))
            .collect(),
    )
}

pub(super) fn local(plan: &Value) -> Option<Value> {
    let mut origins = vec![];
    for origin in coverage(plan)?.origins {
        let mut row = select(
            origin,
            &["component", "source", "adapter", "version", "changed"],
        );
        let mut plugins = vec![];
        for plugin in items(&origin["plugins"]) {
            let mut item = select(plugin, &["name", "type", "apiVersion", "version"]);
            match text(&plugin["type"]) {
                "file-transform" => {
                    item["path"] = plugin["path"].clone();
                    item["changed"] = plugin["changed"].clone();
                }
                "resource" => {
                    let target = &plugin["target"];
                    item["target"] = match text(&target["kind"]) {
                        "json-property" => select(target, &["kind", "path", "pointer"]),
                        "css-variable" => select(target, &["kind", "path", "selector", "name"]),
                        _ => return None,
                    };
                }
                "source" => {}
                _ => return None,
            }
            plugins.push(item);
        }
        row["plugins"] = Value::Array(plugins);
        origins.push(row);
    }
    Some(Value::Array(origins))
}

/// Indices identify incomplete observations in the input order.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginComparison {
    pub ok: bool,
    pub incomplete: Vec<usize>,
    pub different_plugin_ids: Vec<String>,
}

/// Compare the plugins shared by valid v1 provenance artifacts.
pub fn compare_plugin_versions(reports: Vec<Value>) -> PluginComparison {
    let mut incomplete = Vec::new();
    let mut valid = Vec::new();
    let count = reports.len();
    for (i, report) in reports.into_iter().enumerate() {
        let Some(report) = Provenance::shape(&report)
            .then(|| serde_json::from_value::<Provenance>(report).ok())
            .flatten()
            .filter(Provenance::valid)
        else {
            incomplete.push(i);
            continue;
        };
        valid.push(report);
    }
    let mut index = super::revisions::Index::default();
    for report in &valid {
        index.add(&report.plugins);
    }
    let mut ids = index.different().map(str::to_owned).collect::<Vec<_>>();
    ids.sort_unstable();
    PluginComparison {
        ok: count > 0 && incomplete.is_empty() && ids.is_empty(),
        incomplete,
        different_plugin_ids: ids,
    }
}
