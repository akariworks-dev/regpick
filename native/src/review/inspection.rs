//! Match an inspection to a preview without consulting the collector's
//! filesystem. A relative registry may refer to a sibling of an absolute
//! root only when the root matches directly and the sibling is unambiguous.
use super::model::{Bases, Doctor, Health};
use super::schema::{self, items, text};
use crate::paths;
use path_clean::PathClean;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

fn manifest(source: &str) -> Option<String> {
    let location = paths::manifest_location(source).ok()?;
    Some(if paths::local_source(source) {
        Path::new(&location).clean().to_string_lossy().into_owned()
    } else {
        location
    })
}

fn possible_alias(a: &str, b: &str) -> bool {
    if !paths::local_source(a) || !paths::local_source(b) {
        return false;
    }
    let (Some(a), Some(b)) = (manifest(a), manifest(b)) else {
        return false;
    };
    let (a, b) = (Path::new(&a), Path::new(&b));
    let (absolute, relative) = match (a.is_absolute(), b.is_absolute()) {
        (true, false) => (a, b),
        (false, true) => (b, a),
        _ => return false,
    };
    let tail: PathBuf = relative
        .components()
        .skip_while(|c| *c == Component::ParentDir)
        .collect();
    !tail.as_os_str().is_empty() && absolute.ends_with(tail)
}

fn matches(input: &Value, plan: Option<&Value>) -> bool {
    let mut installed = HashMap::new();
    let mut names = HashMap::new();
    let mut paths = HashMap::new();
    for component in items(&input["components"]) {
        let source = text(&component["source"]);
        let name = text(&component["name"]);
        let Some(location) = manifest(source) else {
            return false;
        };
        if name.is_empty()
            || source.is_empty()
            || installed.insert((location, name), component).is_some()
        {
            return false;
        }
        names
            .entry(name)
            .and_modify(|v| *v = None)
            .or_insert(Some(component));
        for file in items(&component["files"]) {
            let path = text(&file["path"]);
            let modified = match text(&file["status"]) {
                "skipped" => continue,
                "modified" => true,
                "clean" => false,
                _ => return false,
            };
            if path.is_empty() || paths.insert(path, (component, modified)).is_some() {
                return false;
            }
        }
    }
    let Some(plan) = plan else {
        return true;
    };
    let mut direct = HashSet::new();
    let mut aliases = HashSet::new();
    let mut lookup = |source: &str, name: &str| {
        if let Some(component) = installed.get(&(manifest(source)?, name)) {
            direct.insert(source.to_owned());
            return Some(*component);
        }
        let sibling = (*names.get(name)?)?;
        if !possible_alias(source, text(&sibling["source"])) {
            return None;
        }
        aliases.insert(source.to_owned());
        Some(sibling)
    };
    let full = items(&plan["skipped"]).is_empty();
    for change in items(&plan["components"]) {
        let previous = lookup(text(&change["source"]), text(&change["name"]));
        if previous.and_then(|c| c["version"].as_str()) != change["currentVersion"].as_str() {
            return false;
        }
        let mut details = HashSet::new();
        for file in items(&change["files"]["details"]) {
            let path = text(&file["path"]);
            let action = text(&file["action"]);
            if path.is_empty() || !details.insert(path) {
                return false;
            }
            let tracked = paths.get(path);
            if let Some((owner, _)) = tracked
                && (action == "create" || previous.is_none_or(|p| !std::ptr::eq(p, *owner)))
            {
                return false;
            }
            if matches!(action, "sync" | "merge") && !tracked.is_some_and(|(_, modified)| *modified)
            {
                return false;
            }
            if matches!(action, "preserve" | "untrack") && tracked.is_none() {
                return false;
            }
        }
        if full
            && previous.is_some_and(|prev| {
                items(&prev["files"])
                    .iter()
                    .any(|f| f["status"] != "skipped" && !details.contains(text(&f["path"])))
            })
        {
            return false;
        }
    }
    let origins = items(&plan["provenance"]);
    for origin in origins {
        if origin["changed"] == true {
            continue;
        }
        let Some(previous) = lookup(text(&origin["source"]), text(&origin["component"])) else {
            return false;
        };
        if !origin["version"].is_null()
            && origin["version"] != previous["version"].as_str().unwrap_or("0.0.0")
        {
            return false;
        }
    }
    (origins.is_empty() || !direct.is_empty()) && aliases.is_subset(&direct)
}

fn bases(input: &Value) -> Bases {
    let report = &input["mergeBases"];
    if report.is_null() {
        return Bases::NotChecked;
    }
    if report["ready"] != true {
        return Bases::NotReady;
    }
    let commit = text(&report["commit"]);
    let total = report["total"].as_u64().unwrap_or_default();
    if !matches!(commit.len(), 40 | 64)
        || !commit
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        || report["lockfile"] != "matches"
        || report["skipped"] != 0
        || total == 0
        || ["verified", "portable", "committed"]
            .iter()
            .any(|k| report[*k] != total)
    {
        return Bases::NotChecked;
    }
    let mut count = 0u64;
    for component in items(&input["components"]) {
        let files = items(&component["files"]);
        let bases = &component["mergeBases"];
        let rows = items(&bases["files"]);
        if !bases["files"].is_array()
            || bases["total"] != files.len()
            || bases["verified"] != files.len()
            || bases["unreadable"] != 0
            || rows.len() != files.len()
            || (!files.is_empty() && bases["storage"] != "portable")
        {
            return Bases::NotChecked;
        }
        let mut paths = files
            .iter()
            .map(|f| text(&f["path"]))
            .collect::<HashSet<_>>();
        if files.iter().any(|f| f["status"] == "skipped")
            || rows.iter().any(|f| {
                f["status"] != "verified"
                    || f["head"] != "matches"
                    || !paths.remove(text(&f["path"]))
            })
        {
            return Bases::NotChecked;
        }
        count += files.len() as u64;
    }
    if count == total {
        Bases::Ready
    } else {
        Bases::NotChecked
    }
}

pub(super) fn inspect(input: &Value, plan: Option<&Value>) -> (Health, Bases) {
    let unknown = (Health::default(), Bases::NotChecked);
    if input["schemaVersion"] != 1 {
        return unknown;
    }
    if input["status"] == "error" {
        return (
            Health {
                status: Doctor::Failed,
                ..Health::default()
            },
            Bases::NotChecked,
        );
    }
    if !schema::doctor(input) {
        return unknown;
    }
    let issues = items(&input["issues"]).len() as u64;
    let warnings = items(&input["warnings"]).len() as u64;
    if (input["status"] == "ok") != (issues == 0) {
        return unknown;
    }
    let status = if issues > 0 {
        Doctor::IssuesFound
    } else if items(&input["components"]).is_empty() {
        Doctor::Untracked
    } else if matches(input, plan) {
        Doctor::Ok
    } else {
        return unknown;
    };
    let evidence = if status == Doctor::Untracked {
        Bases::NotChecked
    } else {
        bases(input)
    };
    (
        Health {
            status,
            issues,
            warnings,
        },
        evidence,
    )
}
