use crate::atomic;
use crate::config::Config;
use crate::documents::{Documents, Scope};
use crate::error::{Error, Result};
use crate::inputs::Inputs;
use crate::layout::{Access, Layout};
use crate::paths::{metadata, protected, slashes, source_id};
use crate::selection::Filter;
use crate::state::{Snapshot, State, TrackedFile};
use crate::transaction::{Mutation, Operation, Target, Transition};
use indexmap::IndexSet;
use path_clean::PathClean;
use regpick_policy::{Removal, remove_file};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
pub struct RemovedFile {
    pub path: String,
    pub action: &'static str,
}

#[derive(Debug, Serialize)]
pub struct Component {
    pub name: String,
    pub source: Option<String>,
    pub version: Option<String>,
    pub files: Vec<RemovedFile>,
}

pub struct RemovalPlan {
    pub components: Vec<Component>,
    previous: Snapshot,
    selected: IndexSet<String>,
    layout: Layout,
    targets: Vec<Target>,
    documents: Documents,
    inputs: Inputs,
}

/// Never cascade removal, including through a record with unknown edges.
fn check_dependents(root: &Path, state: &State, selected: &IndexSet<String>) -> Result<()> {
    let mut removed = HashMap::new();
    for key in selected {
        let record = &state.components[key];
        if let Some(source) = &record.source {
            removed.insert(record.name.as_str(), source_id(root, source)?);
        }
    }
    let sources: HashSet<_> = removed.values().collect();
    let mut dependents = vec![];
    let mut unknown = vec![];
    let mut pairs = vec![];
    let mut names = vec![];
    for (key, record) in &state.components {
        if selected.contains(key) {
            continue;
        }
        let source = record
            .source
            .as_deref()
            .map(|s| source_id(root, s))
            .transpose()?;
        let Some(edges) = &record.registry_dependencies else {
            if source.as_ref().is_none_or(|id| sources.contains(id)) {
                names.push(record.name.as_str());
                unknown.push(json!({"name":record.name,"source":record.source}));
            }
            continue;
        };
        let mut seen = HashSet::new();
        for dependency in edges {
            if !seen.insert(dependency) {
                continue;
            }
            if let Some(id) = removed.get(dependency.as_str())
                && source.as_ref().is_none_or(|s| s == id)
            {
                pairs.push(format!("{} requires {dependency}", record.name));
                dependents.push(
                    json!({"name":record.name,"source":record.source,"dependency":dependency}),
                );
            }
        }
    }
    if !dependents.is_empty() {
        return Err(Error::validation(format!("Cannot remove components still in use: {}. Include the dependents in the same removal or keep their dependencies.",pairs.join(", ")))
            .details(json!({"dependents":dependents})));
    }
    if !unknown.is_empty() {
        return Err(Error::validation(format!("Cannot verify removal. The lockfile has no registry dependency information for {}. Check their registry sources, review regpick update --diff and update these components before retrying.",names.join(", ")))
            .details(json!({"unverifiedComponents":unknown})));
    }
    Ok(())
}

fn inspect(
    root: &Path,
    file: &TrackedFile,
    layout: &Layout,
    owner: &str,
    selected: &IndexSet<String>,
    skipped: &HashSet<PathBuf>,
    targets: &mut Vec<Target>,
) -> Result<&'static str> {
    let location = &layout.locations[&file.path];
    let absolute = root.join(&file.path).clean();
    let Ok(relative) = absolute.strip_prefix(root) else {
        return Ok("keep_external");
    };
    if relative.as_os_str().is_empty() {
        return Ok("keep_external");
    }
    if protected(relative) || skipped.contains(&absolute) {
        return Err(Error::validation(format!(
            "Protected removal target: {}",
            file.path
        )));
    }
    if !location.resolved.starts_with(root) {
        return Ok("keep_external");
    }
    if location.special
        || location.blocked_by.is_some()
        || location.resolved != absolute
        || slashes(relative)
            .split('/')
            .any(|p| p.eq_ignore_ascii_case(".git"))
    {
        return Ok("keep_unsafe");
    }
    let current = location.hash()?;
    let claim = layout.owner(&location.resolved);
    let remaining = claim.is_some_and(|key| !selected.contains(key));
    match remove_file(
        usize::from(claim.is_some()),
        usize::from(remaining),
        claim == Some(owner),
        file.digest(),
        current,
    ) {
        Removal::Delete => {
            let info = metadata(&absolute)?.ok_or_else(stale)?;
            targets.push(Target {
                external: false,
                path: slashes(relative),
                resolved: absolute,
                before: current,
                resource: "file",
                mutation: Mutation::Delete {
                    mode: atomic::mode(&info),
                },
            });
            Ok("delete")
        }
        Removal::KeepUnknown => Ok("keep_unknown"),
        Removal::KeepModified => Ok("keep_modified"),
        Removal::Missing => Ok("missing"),
        Removal::Invalid => Err(Error::validation(format!(
            "Invalid file ownership for {}.",
            file.path
        ))),
    }
}

fn stale() -> Error {
    Error::validation("Removal targets changed while planning. Retry the command.")
}

impl RemovalPlan {
    pub fn prepare(root: &Path, filter: &Filter<'_>) -> Result<Self> {
        if filter.names.is_empty() {
            return Err(Error::validation("Specify components to remove."));
        }
        let mut inputs = Inputs::default();
        let config = if filter.registry.is_some() {
            Config::settings_only(root, &mut inputs)?
        } else {
            Config::default()
        };
        let previous = State::load(root)?;
        let state = &previous.state;
        let selected = filter.select(root, state, &config)?;
        check_dependents(root, state, &selected)?;
        let layout = Layout::read(root, state, Access::Remove)?;
        let mut targets = vec![];
        let mut components = vec![];
        let documents = Documents::plan(
            root,
            state,
            state,
            Scope::Remove(&selected),
            &layout,
            &mut targets,
        )?;
        for key in &selected {
            let record = &state.components[key];
            let skipped = record
                .skipped()
                .iter()
                .map(|p| root.join(p).clean())
                .collect();
            let mut files = vec![];
            for file in &record.files {
                let action = inspect(root, file, &layout, key, &selected, &skipped, &mut targets)?;
                files.push(RemovedFile {
                    path: file.path.clone(),
                    action,
                });
            }
            files.extend(record.skipped().iter().map(|path| RemovedFile {
                path: path.clone(),
                action: "keep_skipped",
            }));
            components.push(Component {
                name: record.name.clone(),
                version: record.version.clone(),
                source: record.source.clone(),
                files,
            });
        }
        crate::layout::check_directories(
            state
                .components
                .iter()
                .filter(|(k, _)| !selected.contains(*k))
                .flat_map(|(_, r)| {
                    r.files
                        .iter()
                        .map(|f| &f.path)
                        .chain(r.properties().iter().map(|v| &v.claim.path))
                        .chain(r.variables().iter().map(|v| &v.claim.path))
                })
                .map(|name| layout.locations[name].resolved.as_path()),
        )?;
        let retained = state
            .components
            .iter()
            .filter(|(k, _)| !selected.contains(*k))
            .map(|(_, r)| r);
        if !targets.is_empty()
            && state.components.values().any(|r| {
                r.dependencies
                    .iter()
                    .chain(&r.dev_dependencies)
                    .any(|p| !p.is_empty())
            })
        {
            let file = root.join("package.json");
            inputs.exists(&file)?;
            if targets
                .iter()
                .any(|t| t.resolved == inputs.locations[&file].resolved)
            {
                crate::packages::project(
                    root,
                    &mut inputs,
                    retained,
                    &crate::packages::Selection::default(),
                    &targets,
                )?;
            }
        }
        Ok(Self {
            components,
            previous,
            selected,
            layout,
            targets,
            documents,
            inputs,
        })
    }

    pub fn report(&self) -> Value {
        let mut report = json!({"schemaVersion":1,"command":"remove","status":"preview","components":self.components});
        self.documents.attach(&mut report, false);
        report
    }

    pub fn commit(mut self, lock: &crate::lock::ProjectLock) -> Result<()> {
        self.inputs.verify(&lock.root)?;
        let mut next = self.previous.state;
        if Layout::read(&lock.root, &next, Access::Remove)? != self.layout {
            return Err(stale());
        }
        self.documents.reconcile(&mut next);
        next.components
            .retain(|key, _| !self.selected.contains(key));
        Transition {
            operation: Operation::Remove,
            previous: self.previous.hash,
            next: &next,
            targets: &self.targets,
            packages: &[],
            bases: Default::default(),
        }
        .commit(lock)
    }
}
