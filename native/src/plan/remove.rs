#[cfg(test)]
pub(crate) mod probes;
use crate::config::Config;
use crate::documents::{Documents, Scope};
use crate::error::{Error, Result};
use crate::inputs::Inputs;
use crate::invocation::Invocation;
use crate::layout::{Access, Layout};
use crate::paths::{protected, slashes, source_id};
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

pub fn preview(args: &Invocation) -> Result<Value> {
    Ok(RemovalPlan::prepare(args, &selection(args)?)?.report())
}

pub fn selection(args: &Invocation) -> Result<Filter<'_>> {
    if args.words.is_empty() || args.words.iter().any(|s| s.trim().is_empty()) {
        return Err(Error::validation(
            "Expected remove <component> [components...].",
        ));
    }
    Ok(Filter {
        registry: args.registry.as_deref(),
        names: &args.words,
        exclude: &[],
    })
}

#[derive(Debug, Serialize)]
pub struct RemovedFile {
    pub path: String,
    pub action: &'static str,
    #[serde(skip)]
    hash: Option<regpick_policy::Digest>,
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
    pub(super) previous: Snapshot,
    selected: IndexSet<String>,
    layout: Layout,
    pub(super) targets: Vec<Target>,
    documents: Documents,
    pub(super) inputs: Inputs,
}

/// The v1 approval binds the inspection before adding the CLI envelope.
/// Move the same rows into the response after computing the approval.
pub(super) struct Inspection(pub(super) Value);

impl Inspection {
    pub fn report(mut self) -> Value {
        self.0
            .as_object_mut()
            .expect("removal inspection")
            .shift_insert(0, "schemaVersion".into(), 1.into());
        self.0
    }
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
) -> Result<(&'static str, Option<regpick_policy::Digest>)> {
    let location = &layout.locations[&file.path];
    let absolute = root.join(&file.path).clean();
    let Ok(relative) = absolute.strip_prefix(root) else {
        return Ok(("keep_external", None));
    };
    if relative.as_os_str().is_empty() {
        return Ok(("keep_external", None));
    }
    if protected(relative) || skipped.contains(&absolute) {
        return Err(Error::validation(format!(
            "Protected removal target: {}",
            file.path
        )));
    }
    if !location.resolved.starts_with(root) {
        return Ok(("keep_external", None));
    }
    if location.special
        || location.blocked_by.is_some()
        || location.resolved != absolute
        || slashes(relative)
            .split('/')
            .any(|p| p.eq_ignore_ascii_case(".git"))
    {
        return Ok(("keep_unsafe", None));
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
            targets.push(Target {
                external: false,
                path: slashes(relative),
                resolved: absolute,
                before: current,
                resource: "file",
                mutation: Mutation::Delete {
                    mode: location.mode,
                },
            });
            Ok(("delete", current))
        }
        Removal::KeepUnknown => Ok(("keep_unknown", None)),
        Removal::KeepModified => Ok(("keep_modified", current)),
        Removal::Missing => Ok(("missing", None)),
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
    pub fn prepare(args: &Invocation, filter: &Filter<'_>) -> Result<Self> {
        let root = &args.root;
        if filter.names.is_empty() {
            return Err(Error::validation("Specify components to remove."));
        }
        let mut inputs = Inputs::new(args.extensions);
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
                let (action, hash) =
                    inspect(root, file, &layout, key, &selected, &skipped, &mut targets)?;
                files.push(RemovedFile {
                    path: file.path.clone(),
                    action,
                    hash,
                });
            }
            files.extend(record.skipped().iter().map(|path| RemovedFile {
                path: path.clone(),
                action: "keep_skipped",
                hash: None,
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
        // Shared document checks do not authorize a file deletion.
        // Observe the manifest only if a deletion could remove it.
        if targets
            .iter()
            .any(|t| matches!(t.mutation, Mutation::Delete { .. }))
            && state.components.values().any(|r| {
                r.dependencies
                    .iter()
                    .chain(&r.dev_dependencies)
                    .any(|p| !p.is_empty())
            })
        {
            let file = root.join("package.json");
            inputs.exists(&file)?;
            if targets.iter().any(|t| {
                matches!(t.mutation, Mutation::Delete { .. })
                    && t.resolved == inputs.locations[&file].resolved
            }) {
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

    pub(super) fn inspection(&self) -> Inspection {
        let mut data = json!({"command":"remove","status":"preview","components":self.components});
        self.documents.attach(&mut data, false);
        Inspection(data)
    }

    pub fn report(&self) -> Value {
        self.inspection().report()
    }

    pub(super) fn snapshots(&self, root: &Path) -> Vec<Value> {
        self.components
            .iter()
            .flat_map(|c| &c.files)
            .filter_map(|file| {
                if file.action == "keep_skipped" {
                    return None;
                }
                let absolute = root.join(&file.path).clean();
                if absolute == root || !absolute.starts_with(root) {
                    return None;
                }
                let location = &self.layout.locations[&file.path];
                let mut item =
                    json!({"path":file.path,"resolved":location.resolved,"mode":location.mode});
                if let Some(hash) = file.hash {
                    item["hash"] = hex::encode(hash).into();
                }
                if let Some(blocked) = &location.blocked_by {
                    item["blockedBy"] = json!(root.join(blocked));
                }
                Some(item)
            })
            .collect()
    }

    pub(super) fn next(&self, mut state: State) -> State {
        self.documents.reconcile(&mut state);
        state
            .components
            .retain(|key, _| !self.selected.contains(key));
        state
    }

    pub fn commit(mut self, lock: &crate::lock::ProjectLock) -> Result<()> {
        self.inputs.verify(&lock.root)?;
        if Layout::read(&lock.root, &self.previous.state, Access::Remove)? != self.layout {
            return Err(stale());
        }
        // Kept files do not appear in the write set. Recheck their evidence
        // separately so a racing edit cannot silently change the inspection.
        for file in self.components.iter().flat_map(|c| &c.files) {
            if matches!(file.action, "keep_modified" | "missing" | "keep_unknown") {
                let current = self.layout.locations[&file.path].hash()?;
                let changed = match file.action {
                    "keep_unknown" => current.is_none(),
                    _ => current != file.hash,
                };
                if changed {
                    return Err(stale());
                }
            }
        }
        let previous = std::mem::take(&mut self.previous.state);
        let next = self.next(previous);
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

pub fn run(args: &Invocation) -> Result<serde_json::Value> {
    if args.machine && !args.preview {
        return Err(Error::validation(
            "Use remove --dry-run with --json to preview changes.",
        ));
    }
    let filter = selection(args)?;
    crate::transaction::Pending::Recover.preview_or_write(args, args.preview, |lock| {
        remove_selected(args, &filter, lock)
    })
}

fn remove_selected(
    args: &Invocation,
    filter: &Filter<'_>,
    lock: Option<&crate::lock::ProjectLock>,
) -> Result<serde_json::Value> {
    let plan = RemovalPlan::prepare(args, filter)?;
    let Some(lock) = lock else {
        return Ok(plan.report());
    };
    args.ui()
        .notify(crate::interaction::Notice::Removal(&plan.report()));
    if !args.approved && !args.interactive {
        return Err(Error::validation(
            "Review remove --dry-run, then use --yes to remove components in a non-interactive terminal.",
        ));
    }
    if !args.approved {
        args.ui().confirm(crate::interaction::Confirm::Remove)?;
    }
    let count = plan.components.len();
    plan.commit(lock)?;
    Ok(
        serde_json::json!({"message":format!("Removed {count} component{}.",if count==1{""}else{"s"})}),
    )
}
