//! Resolve every destination first. Shorthand imports can depend on
//! siblings and must keep the original choice on a selective update.
use super::config::{Layout, safe};
use super::{File, Manifest, error};
use crate::error::Result;
use crate::imports;
use crate::paths::slashes;
use crate::selection::identifier;
use crate::state::Record;
use path_clean::PathClean;
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, LazyLock};

const GROUPS: [(&str, &str); 4] = [
    ("registry:ui", "ui"),
    ("registry:component", "components"),
    ("registry:lib", "lib"),
    ("registry:hook", "hooks"),
];

fn target(file: &File, layout: &Layout) -> Result<String> {
    let group = GROUPS
        .iter()
        .find(|(kind, _)| *kind == file.kind)
        .map(|p| p.1);
    if group.is_none() && !matches!(file.kind.as_str(), "registry:page" | "registry:file") {
        return Err(error(format!(
            "Unsupported shadcn file type {}.",
            file.kind
        )));
    }
    if let Some(value) = file.target.as_deref().filter(|s| !s.is_empty()) {
        if !safe(value) {
            return Err(error("Invalid shadcn target path."));
        }
        for (_, key) in GROUPS {
            if let Some(tail) = value.strip_prefix(&format!("@{key}/")) {
                return Ok(slashes(
                    &Path::new(&layout.directory(key)?)
                        .join(tail.trim_start_matches('/'))
                        .clean(),
                ));
            }
        }
        if value.starts_with(['@', '~']) || value.contains(['{', '}']) {
            return Err(error("Unsupported shadcn target placeholder."));
        }
        if value.starts_with("src/") || !layout.src {
            return Ok(value.to_owned());
        }
        return Ok(slashes(&Path::new("src").join(value).clean()));
    }
    let group = group.ok_or_else(|| error(format!("Set a target for {}.", file.kind)))?;
    let file = file
        .path
        .as_ref()
        .and_then(|path| Path::new(path).file_name())
        .ok_or_else(|| error("Invalid shadcn file name."))?;
    Ok(slashes(
        &Path::new(&layout.directory(group)?).join(file).clean(),
    ))
}

pub fn prepare(file: &File, layout: &Layout) -> Result<String> {
    if !file.path.as_deref().is_some_and(safe)
        || file.content.is_none()
        || file.url.as_ref().is_some_and(|s| !s.is_empty())
    {
        return Err(error(
            "Expected an inline file with path and content. Use a built registry item, not the registry index.",
        ));
    }
    let path = target(file, layout)?;
    let name = path.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    if matches!(
        name.as_str(),
        ".env" | ".npmrc" | "package.json" | "components.json"
    ) || name.starts_with(".env.")
    {
        return Err(error(format!(
            "Unsupported shadcn configuration target {path}."
        )));
    }
    Ok(path)
}

pub fn shorthand(name: &str, layout: &Layout, targets: &HashSet<&str>) -> Result<&'static str> {
    let prefix = format!("{}/{name}", layout.directory("ui")?);
    let sibling = layout.aliases["ui"] == format!("{}/ui", layout.aliases["components"])
        && [".tsx", ".ts", ".jsx", ".js"]
            .iter()
            .any(|e| targets.contains(format!("{prefix}{e}").as_str()));
    Ok(if sibling { "ui" } else { "components" })
}

pub fn rewrite_import(
    spec: &str,
    layout: &Layout,
    alias_cn: bool,
    mut group: impl FnMut(&str) -> Result<&'static str>,
) -> Result<Option<String>> {
    let normalized;
    let value = if spec == "#registry" || spec.starts_with("#registry/") || spec.starts_with("#/") {
        normalized = spec.replacen('#', if spec.starts_with("#/") { "@" } else { "@/" }, 1);
        &normalized
    } else {
        spec
    };
    let aliases = &layout.aliases;
    let registry = value.strip_prefix("@/registry/");
    let tail = registry
        .and_then(|s| s.split_once('/'))
        .filter(|(scope, _)| !scope.is_empty())
        .map(|(_, tail)| tail);
    if (alias_cn && value == "cn") || value == "@/lib/utils" || tail == Some("lib/utils") {
        return Ok(Some(aliases["utils"].clone()));
    }
    if value == "@/registry" || registry.is_some_and(|s| !s.is_empty() && !s.contains('/')) {
        return Ok(Some(aliases["components"].clone()));
    }
    let tail = tail.filter(|s| !s.is_empty()).map(|s| {
        s.strip_prefix("blocks/")
            .and_then(|s| s.split_once('/'))
            .map_or(s, |(_, n)| n)
    });
    let Some(mut name) = tail.or_else(|| value.strip_prefix("@/")) else {
        return Ok(None);
    };
    if name == "components/ui" || name.starts_with("components/ui/") {
        name = &name["components/".len()..];
    }
    for (_, key) in GROUPS {
        if let Some(rest) = name
            .strip_prefix(key)
            .filter(|s| s.is_empty() || s.starts_with('/'))
        {
            return Ok(Some(format!("{}{rest}", aliases[key])));
        }
    }
    if tail.is_some() {
        if !identifier(name) {
            return Err(error(format!("Unsupported registry import {value}.")));
        }
        return Ok(Some(format!("{}/{name}", aliases[group(name)?])));
    }
    Ok(None)
}

pub fn transform<'a>(
    manifest: &mut Manifest,
    layout: &Layout,
    previous: impl Fn(&str) -> Option<&'a Record>,
) -> Result<()> {
    static DIRECTIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^(?:"use client"|'use client');?[ \t]*(?:\r?\n\s*|$)"#).unwrap()
    });
    for item in manifest.items.values_mut() {
        for file in &mut item.files {
            file.target = Some(
                prepare(file, layout)
                    .map_err(|e| error(format!("Cannot plan {}. {}", item.name, e.message)))?,
            );
        }
    }
    let paths = manifest
        .items
        .values()
        .flat_map(|i| i.files.iter().filter_map(|f| f.target.clone()))
        .collect::<Vec<_>>();
    let targets = paths.iter().map(String::as_str).collect::<HashSet<_>>();
    for item in manifest.items.values_mut() {
        let saved = previous(&item.name).and_then(|r| r.extra.get("shadcnImports"));
        let mut chosen = Map::new();
        let mut group = |name: &str| {
            let key = match saved.and_then(|s| s[name].as_str()) {
                Some("ui") => "ui",
                Some("components") => "components",
                _ => shorthand(name, layout, &targets)?,
            };
            chosen.insert(name.to_owned(), Value::String(key.to_owned()));
            Ok(key)
        };
        let cn = item.name.starts_with("@shadcn/")
            && !item
                .dependencies
                .iter()
                .any(|p| p == "cn" || p.starts_with("cn@"));
        let contextual =
            |e: crate::error::Error| error(format!("Cannot plan {}. {}", item.name, e.message));
        for file in &mut item.files {
            let target = file.target.as_deref().expect("prepared target");
            if !imports::is_module(target) {
                continue;
            }
            let mut text = file.content.take().expect("prepared content");
            if !layout.rsc
                && let Some(prefix) = DIRECTIVE.find(&text)
            {
                file.directive = Some(Arc::from(prefix.as_str()));
                text = Arc::from(&text[prefix.end()..]);
            }
            let specifiers = imports::specifiers(&text, target).map_err(contextual)?;
            file.content = Some(
                imports::rewrite(text, &specifiers, |s| {
                    rewrite_import(s, layout, cn, &mut group)
                })
                .map_err(contextual)?,
            );
        }
        item.shadcn_imports = (!chosen.is_empty()).then_some(Value::Object(chosen));
    }
    Ok(())
}
