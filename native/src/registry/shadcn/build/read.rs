//! Load only `<checked-name>.json` next to the index. Neither the index nor
//! the item is allowed to supply a URL or an alternate path to its content.
use super::super::{Item, Variables, decode, schema};
use crate::error::{Error, Result};
use crate::invocation::Invocation;
use crate::paths;
use crate::registry::model::unsupported;
use crate::selection::{identifier, namespace};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

pub(super) struct Catalog {
    pub dir: PathBuf,
    pub scope: String,
    pub entries: BTreeMap<String, Value>,
    pub selected: HashSet<String>,
    pub reserved: HashSet<String>,
}

fn read(dir: &Path, file: &str) -> Result<Value> {
    let path = dir.join(file);
    let invalid =
        || Error::validation(format!("Expected a regular {file} in the build directory."));
    if !paths::metadata(&path)?.is_some_and(|m| m.is_file())
        || paths::canonical(&path).ok().as_ref() != Some(&path)
    {
        return Err(invalid());
    }
    let bytes = paths::read_regular(&path)?.ok_or_else(invalid)?;
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        .map_err(|_| Error::validation(format!("Expected valid UTF-8 JSON in {file}.")))
}

fn scope(index: &Value, registry: Option<&str>) -> Result<String> {
    let value = match (registry, index["name"].as_str()) {
        (Some(name), _) => name.to_owned(),
        (_, Some("shadcn/ui")) => "@shadcn".into(),
        (_, Some(name)) if name.starts_with('@') => name.to_owned(),
        (_, Some(name)) => format!("@{name}"),
        _ => String::new(),
    };
    if namespace(&value) {
        Ok(value)
    } else {
        Err(Error::validation(
            "Select the build namespace with --registry @namespace.",
        ))
    }
}

pub(super) fn catalog(args: &Invocation, source: &str) -> Result<Catalog> {
    if !schema::local(source) {
        return Err(Error::validation(
            "Expected a local shadcn build directory.",
        ));
    }
    let dir = paths::resolve(&args.root, source)?.resolved;
    if !dir.is_dir() {
        return Err(Error::validation(
            "Expected a local directory produced by shadcn build.",
        ));
    }
    let mut index = read(&dir, "registry.json")?;
    let count = index["items"].as_array().map_or(0, Vec::len);
    if count == 0 {
        return Err(Error::validation(
            "Expected a non-empty registry.json index in the build directory.",
        ));
    }
    if let Some(first) = schema::check(&index).first() {
        return Err(Error::validation(format!(
            "Invalid registry.json at {} {}",
            first.path, first.message
        )));
    }
    let page = &index["pagination"];
    if index["include"].as_array().is_some_and(|a| !a.is_empty())
        || (page.is_object()
            && (page["offset"].as_f64() != Some(0.0)
                || page["total"].as_f64() != Some(count as f64)
                || page["hasMore"] == true))
    {
        return Err(Error::validation(
            "Use a complete shadcn build without includes or pagination.",
        ));
    }
    if count > 2000 {
        return Err(Error::validation("Registry graph exceeds 2000 items."));
    }
    let scope = scope(&index, args.registry.as_deref())?;
    let mut entries = BTreeMap::new();
    let mut reserved = HashSet::from(["registry".into()]);
    for (i, entry) in index["items"]
        .as_array_mut()
        .expect("checked items")
        .drain(..)
        .enumerate()
    {
        let name = entry["name"]
            .as_str()
            .filter(|s| identifier(s))
            .ok_or_else(|| {
                Error::validation(format!("Invalid registry item name at items[{i}]."))
            })?;
        if !reserved.insert(name.to_ascii_lowercase()) {
            return Err(Error::validation(format!(
                "Duplicate or reserved registry name: {name}."
            )));
        }
        entries.insert(format!("{scope}/{name}"), entry);
    }
    let mut selected = HashSet::new();
    let prefix = format!("{scope}/");
    for name in &args.select {
        let full = format!("{prefix}{}", name.strip_prefix(&prefix).unwrap_or(name));
        if !entries.contains_key(&full) {
            return Err(Error::validation(format!(
                "Unknown item in {scope}: {name}."
            )));
        }
        selected.insert(full);
    }
    Ok(Catalog {
        dir,
        scope,
        entries,
        selected,
        reserved,
    })
}

fn strings(values: &Value) -> Vec<&str> {
    let mut strings: Vec<_> = values
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    strings.sort_unstable();
    strings
}

fn legacy(path: &str) -> &str {
    if let Some((style, rest)) = path
        .strip_prefix("registry/")
        .and_then(|s| s.split_once('/'))
        && !style.is_empty()
        && !style.starts_with('.')
        && style
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        && rest
            .split_once('/')
            .is_some_and(|(key, _)| matches!(key, "ui" | "lib" | "components" | "hooks"))
    {
        return rest;
    }
    path
}

fn paths(files: &Value, strip: bool) -> Vec<(&str, &str, &str)> {
    let mut result: Vec<_> = files
        .as_array()
        .into_iter()
        .flatten()
        .map(|f| {
            let path = f["path"].as_str().unwrap_or_default();
            (
                if strip { legacy(path) } else { path },
                f["type"].as_str().unwrap_or_default(),
                f["target"].as_str().unwrap_or_default(),
            )
        })
        .collect();
    result.sort_unstable();
    result
}

fn mismatch(index: &Value, item: &Value) -> Option<&'static str> {
    if index["name"] != item["name"] || index["type"] != item["type"] {
        return Some("name or type");
    }
    for key in ["dependencies", "devDependencies", "registryDependencies"] {
        if index[key].is_array() && strings(&index[key]) != strings(&item[key]) {
            return Some(key);
        }
    }
    if index["files"].is_array() {
        let built = paths(&item["files"], false);
        if paths(&index["files"], false) != built && paths(&index["files"], true) != built {
            return Some("files");
        }
    }
    if index["cssVars"] != item["cssVars"] {
        return Some("cssVars");
    }
    (unsupported(index) != unsupported(item)).then_some("registry operations")
}

pub(super) fn item(
    dir: &Path,
    name: &str,
    index: &Value,
) -> std::result::Result<(Item, Variables), String> {
    let file = format!("{}.json", index["name"].as_str().expect("valid item name"));
    let value = read(dir, &file).map_err(|e| e.message)?;
    if !value.is_object() {
        return Err(format!("Expected a registry item in {file}."));
    }
    if let Some(first) = schema::check(&value).first() {
        return Err(format!(
            "Invalid item in {file} at {} {}",
            first.path, first.message
        ));
    }
    if schema::catalog(&value) {
        return Err(format!("Invalid item in {file}."));
    }
    if [index, &value].iter().any(|entry| {
        entry.get("files").is_none()
            && ["url", "href", "path"]
                .iter()
                .any(|key| entry.get(key).is_some())
    }) {
        return Err(format!(
            "Use a built item instead of a reference in {file}."
        ));
    }
    if let Some(field) = mismatch(index, &value) {
        return Err(format!(
            "Mismatch between {file} and registry.json ({field}). Rebuild the registry."
        ));
    }
    if value["files"].as_array().is_some_and(|files| {
        files
            .iter()
            .any(|f| !f["content"].is_string() || f.get("url").is_some())
    }) {
        return Err(format!(
            "Expected inline file content in {file}. Run shadcn build first."
        ));
    }
    let (item, tokens) =
        decode(value, name).map_err(|_| format!("Invalid registry item in {file}."))?;
    if item.files.is_empty()
        && tokens.is_empty()
        && item.registry_dependencies.is_empty()
        && item.dependencies.is_empty()
        && item.dev_dependencies.is_empty()
        && item.unsupported.is_empty()
    {
        return Err(format!("Missing files or dependencies in {file}."));
    }
    Ok((item, tokens))
}
