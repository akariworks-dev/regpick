//! Group requirements once, including retained owners. A missing package may
//! produce a command only when the reviewed selection actually requested it.
mod execution;
mod ranges;
pub(crate) use execution::reserved_manager;
pub use execution::{Execution, prepare, validate_targets};

use crate::error::{Error, ErrorCode, Result};
use crate::inputs::Inputs;
use crate::registry::Item;
use crate::state::Record;
use crate::transaction::{Mutation, Target};
use indexmap::{IndexMap, IndexSet};
use path_clean::PathClean;
pub use ranges::Reason;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

pub fn valid(spec: &str) -> bool {
    !spec.trim().is_empty()
        && !spec.trim_start().starts_with('-')
        && !spec.contains(['\0', '\r', '\n'])
}

pub fn spec(raw: &str) -> (&str, Option<&str>) {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^((?:@[a-zA-Z0-9_.~-]+/)?[a-zA-Z0-9_.~-]+)(?:@(.*))?$").unwrap()
    });
    if let Some(parts) = NAMED.captures(raw)
        && !(raw.starts_with("git@") && raw.contains(':'))
    {
        return (
            parts.get(1).unwrap().as_str(),
            parts
                .get(2)
                .map(|p| p.as_str())
                .filter(|v| !v.trim().is_empty()),
        );
    }
    (raw, None)
}

fn source_key(value: &str) -> Option<String> {
    static LOCAL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:\.{1,2}[\\/]|/|[A-Za-z]:[\\/])").unwrap());
    static OPAQUE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:https?://|git(?:\+[\w.-]+)?://|git@[^:]+:|(?:github|gitlab|bitbucket|link|portal|file):|[\w.-]+/)").unwrap()
    });
    if let Some(local) = value
        .strip_prefix("file:")
        .filter(|p| !p.starts_with("//"))
        .or_else(|| LOCAL.is_match(value).then_some(value))
    {
        return Some(format!("file:{}", Path::new(local).clean().display()));
    }
    OPAQUE.is_match(value).then(|| value.to_owned())
}

#[derive(Default, Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Packages {
    pub dependencies: Vec<String>,
    pub dev_dependencies: Vec<String>,
}

impl Packages {
    pub fn all(&self) -> impl Iterator<Item = &str> {
        self.dependencies
            .iter()
            .chain(&self.dev_dependencies)
            .map(String::as_str)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Requirements<'a> {
    name: &'a str,
    source: Option<&'a str>,
    runtime: &'a [String],
    dev: &'a [String],
}

impl<'a> From<&'a Item> for Requirements<'a> {
    fn from(item: &'a Item) -> Self {
        Self {
            name: &item.name,
            source: None,
            runtime: &item.dependencies,
            dev: &item.dev_dependencies,
        }
    }
}
impl<'a> From<&'a Record> for Requirements<'a> {
    fn from(record: &'a Record) -> Self {
        Self {
            name: &record.name,
            source: record.source.as_deref(),
            runtime: record.dependencies.as_deref().unwrap_or_default(),
            dev: record.dev_dependencies.as_deref().unwrap_or_default(),
        }
    }
}

#[derive(Debug, Serialize, serde::Deserialize)]
pub struct Requirement {
    component: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

#[derive(Debug, Serialize, serde::Deserialize)]
pub struct Issue {
    pub package: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    declared: Option<String>,
    requirements: Vec<Requirement>,
    pub(crate) reason: Reason,
}

impl Issue {
    pub fn description(value: &Value) -> String {
        Self::deserialize(value).expect("package issue").describe()
    }

    pub fn describe(&self) -> String {
        let (prefix, advice) = match self.reason {
            Reason::Incompatible => (
                "No compatible version found",
                "Review the ranges in package.json and each component. Choose compatible releases or omit the affected components.",
            ),
            Reason::Ambiguous => (
                "Cannot combine package manager specifications",
                "Align the package specifications across components or select compatible releases.",
            ),
            Reason::Unverified => (
                "Cannot verify package manager specification",
                "Check the existing declaration with your package manager before relying on it.",
            ),
        };
        let mut lines = vec![format!("{prefix} for {}:", self.package)];
        if let Some(version) = &self.declared {
            lines.push(format!("  Project: {version}"));
        }
        for r in &self.requirements {
            let suffix = r
                .source
                .as_deref()
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            lines.push(format!(
                "  {}: {}{suffix}",
                r.component,
                r.version.as_deref().unwrap_or("*")
            ));
        }
        lines.push(format!("  {advice}"));
        lines.join("\n")
    }

    pub fn finding(&self) -> Value {
        let mut value = json!(self);
        value["code"] = "dependency_conflict".into();
        value
    }
}

#[derive(Default, Debug)]
pub struct Resolution {
    pub packages: Packages,
    pub conflicts: Vec<Issue>,
    pub warnings: Vec<Issue>,
    missing: Vec<String>,
}

impl Resolution {
    pub fn check(&self) -> Result<()> {
        if !self.missing.is_empty() {
            return Err(Error::validation(format!(
                "The planned change to package.json removes declarations still required by installed components: {}. Keep these declarations or review the affected components together.",
                self.missing.join(", ")
            )));
        }
        if !self.conflicts.is_empty() {
            let messages = self
                .conflicts
                .iter()
                .map(Issue::describe)
                .collect::<Vec<_>>()
                .join("\n");
            return Err(Error::validation(format!("Dependency conflict detected.\n{messages}\nInstallation stopped before writing files."))
                .details(json!({"conflicts":self.conflicts})));
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Declared {
    pub versions: HashMap<String, String>,
    sources: HashSet<String>,
}

impl Declared {
    fn parse(bytes: &[u8], name: &str) -> Result<Self> {
        let invalid = || Error::validation(format!("Invalid package declarations in {name}"));
        let value: Value = serde_json::from_slice(
            bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes),
        )
        .map_err(|_| {
            if name == "the planned package.json" {
                Error::validation("Expected valid JSON in the planned package.json.")
            } else {
                Error::new(ErrorCode::JsonError, format!("Failed to read JSON: {name}"))
            }
        })?;
        let root = value.as_object().ok_or_else(invalid)?;
        let mut versions = HashMap::new();
        for section in ["devDependencies", "dependencies", "optionalDependencies"] {
            if let Some(group) = root.get(section) {
                for (key, value) in group.as_object().ok_or_else(invalid)? {
                    versions.insert(key.clone(), value.as_str().ok_or_else(invalid)?.to_owned());
                }
            }
        }
        let sources = versions.values().filter_map(|s| source_key(s)).collect();
        Ok(Self { versions, sources })
    }

    pub fn read(root: &Path, inputs: &mut Inputs) -> Result<Self> {
        let file = root.join("package.json");
        if !inputs.exists(&file)? {
            return Ok(Self::default());
        }
        Self::parse(&inputs.read(&file)?, &file.to_string_lossy())
    }
}

#[derive(Default)]
pub struct Selection<'a> {
    checked: HashSet<&'a str>,
    requested: HashSet<&'a str>,
}

impl<'a> Selection<'a> {
    pub fn new(
        checked: impl IntoIterator<Item = &'a Record>,
        requested: impl IntoIterator<Item = &'a Packages>,
    ) -> Self {
        let checked = checked
            .into_iter()
            .map(Requirements::from)
            .flat_map(|r| r.runtime.iter().chain(r.dev))
            .map(|s| spec(s).0)
            .collect();
        let requested = requested
            .into_iter()
            .flat_map(Packages::all)
            .map(|s| spec(s).0)
            .collect();
        Self { checked, requested }
    }
}

struct Claim<'a> {
    owner: Requirements<'a>,
    version: Option<&'a str>,
    dev: bool,
}

fn group<'a>(items: &[Requirements<'a>]) -> IndexMap<&'a str, Vec<Claim<'a>>> {
    let mut groups = IndexMap::<_, Vec<_>>::new();
    for dev in [false, true] {
        for &owner in items {
            let mut seen = HashSet::new();
            for entry in if dev { owner.dev } else { owner.runtime } {
                if seen.insert(entry) {
                    let (name, version) = spec(entry);
                    groups.entry(name).or_default().push(Claim {
                        owner,
                        version,
                        dev,
                    });
                }
            }
        }
    }
    groups
}

pub fn resolve<'a>(
    items: impl IntoIterator<Item = Requirements<'a>>,
    declared: &Declared,
    selection: Option<&Selection<'_>>,
    previous: Option<&Declared>,
) -> Resolution {
    let mut result = Resolution::default();
    for (name, claims) in group(&items.into_iter().collect::<Vec<_>>()) {
        let source = claims[0]
            .version
            .is_none()
            .then(|| source_key(name))
            .flatten();
        if source
            .as_ref()
            .is_some_and(|s| declared.sources.contains(s))
        {
            continue;
        }
        let current = declared.versions.get(name);
        let changed = previous.is_some_and(|p| {
            p.versions.get(name) != current
                || source.as_ref().is_some_and(|s| p.sources.contains(s))
        });
        if !changed && selection.is_some_and(|s| !s.checked.contains(name)) {
            continue;
        }
        let requested = selection.is_none_or(|s| s.requested.contains(name));
        if changed && current.is_none() && !requested {
            result.missing.push(name.into());
            continue;
        }
        let versions: IndexSet<_> = claims.iter().filter_map(|r| r.version).collect();
        match ranges::resolve(versions, current.map(String::as_str)) {
            Err(reason) => {
                let issue = Issue {
                    package: name.into(),
                    declared: current.cloned(),
                    reason,
                    requirements: claims
                        .into_iter()
                        .map(|c| Requirement {
                            component: c.owner.name.into(),
                            source: c.owner.source.map(String::from),
                            version: c.version.map(String::from),
                        })
                        .collect(),
                };
                if reason == Reason::Unverified {
                    result.warnings.push(issue);
                } else {
                    result.conflicts.push(issue);
                }
            }
            Ok(version) if current.is_none() && requested => {
                let spec = version.map_or_else(|| name.into(), |v| format!("{name}@{v}"));
                if claims[0].dev {
                    result.packages.dev_dependencies.push(spec);
                } else {
                    result.packages.dependencies.push(spec);
                }
            }
            Ok(_) => {}
        }
    }
    result
}

/// Account for a tracked manifest being replaced or deleted by the plan.
/// Only the selection may add packages, even after a manifest edit.
pub fn project<'a>(
    root: &Path,
    inputs: &mut Inputs,
    items: impl IntoIterator<Item = &'a Record>,
    selection: &Selection<'_>,
    targets: &[Target],
) -> Result<(Declared, Resolution)> {
    let previous = Declared::read(root, inputs)?;
    let path = &inputs.locations[&root.join("package.json")].resolved;
    let effective = targets
        .iter()
        .find(|t| t.resolved == *path)
        .map(|t| match &t.mutation {
            Mutation::Delete { .. } => Ok(Some(Declared::default())),
            Mutation::Write(text) => {
                Declared::parse(text.as_bytes(), "the planned package.json").map(Some)
            }
            Mutation::Check => Ok(None),
        })
        .transpose()?
        .flatten();
    let result = resolve(
        items.into_iter().map(Requirements::from),
        effective.as_ref().unwrap_or(&previous),
        Some(selection),
        effective.as_ref().map(|_| &previous),
    );
    if !result.missing.is_empty() {
        result.check()?;
    }
    Ok((previous, result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prefer_runtime_and_leave_manager_references_opaque() {
        let a = Record {
            name: "a".into(),
            dev_dependencies: Some(vec!["shared@^2".into(), "test".into()]),
            ..Record::default()
        };
        let b = Record {
            name: "b".into(),
            dependencies: Some(vec![
                "ui".into(),
                "shared".into(),
                "ui".into(),
                "@org/pkg@workspace:*".into(),
            ]),
            ..Record::default()
        };
        let result = resolve([(&a).into(), (&b).into()], &Declared::default(), None, None);
        assert_eq!(
            result.packages.dependencies,
            ["ui", "shared@^2", "@org/pkg@workspace:*"]
        );
        assert_eq!(result.packages.dev_dependencies, ["test"]);
        assert_eq!(
            spec("@org/pkg@npm:@alt/lib@^1"),
            ("@org/pkg", Some("npm:@alt/lib@^1"))
        );
        assert_eq!(
            spec("git@host:user/project"),
            ("git@host:user/project", None)
        );
        assert_eq!(spec("@org/pkg@"), ("@org/pkg", None));
        assert!(!valid("  --ignore-scripts"));
        assert!(!valid("foo\nbar"));
    }
}
