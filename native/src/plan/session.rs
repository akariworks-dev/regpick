//! Resolve one request from a single snapshot. Selection and exclusions
//! are settled before fetching file bodies or suggesting package commands.
use super::change::{Change, File, Materialized};
use super::destination;
use super::request::{Kind, Mode, Request};
use crate::config::{Config, OverwritePolicy};
use crate::error::{Error, Result};
use crate::graph::Graph;
use crate::imports::Aliases;
use crate::inputs::Inputs;
use crate::output;
use crate::paths::source_id;
use crate::prompt;
use crate::registry::candidate::Candidate;
use crate::registry::shadcn;
use crate::registry::{Manifest, Reader};
use crate::selection::{Filter, SHADCN, namespace};
use crate::state::{Snapshot, State};
use indexmap::{IndexMap, IndexSet};
use path_clean::PathClean;
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub struct Session {
    pub plugins: crate::plugins::Plugins,
    pub previous: Snapshot,
    pub config: Config,
    pub inputs: Inputs,
    pub changes: Vec<Change>,
    pub skipped: Vec<String>,
    pub candidate: Option<String>,
    pub external: Vec<serde_json::Value>,
    pub layout: Option<shadcn::Layout>,
    pub decisions: Vec<serde_json::Value>,
}

type Installed<'a> = HashMap<&'a str, &'a str>;

/// Resolve legacy storage keys once. A suffix cursor amortizes allocating
/// names shared by several registries, even for long sequences of #N keys.
struct Owners<'a> {
    registries: HashMap<String, Installed<'a>>,
    used: HashSet<String>,
    counters: HashMap<String, usize>,
}

impl<'a> Owners<'a> {
    fn new(root: &Path, state: &'a State) -> Result<Self> {
        let mut registries = HashMap::<_, Installed<'_>>::new();
        for (key, record) in &state.components {
            if let Some(source) = &record.source {
                registries
                    .entry(source_id(root, source)?)
                    .or_default()
                    .insert(&record.name, key);
            }
        }
        Ok(Self {
            registries,
            used: state.components.keys().cloned().collect(),
            counters: HashMap::new(),
        })
    }

    fn key(&mut self, name: &str) -> String {
        if self.used.insert(name.into()) {
            return name.into();
        }
        let cursor = self.counters.entry(name.into()).or_insert(2);
        loop {
            let key = format!("{name}#{}", *cursor);
            *cursor += 1;
            if self.used.insert(key.clone()) {
                return key;
            }
        }
    }
}

fn choose(manifest: &Manifest, request: &Request<'_>) -> Result<Vec<String>> {
    if request.args.has("all") {
        return Ok(manifest.items.keys().cloned().collect());
    }
    if request.names.is_empty() {
        if !request.interactive {
            return Err(Error::validation("Specify components to install."));
        }
        let picked = prompt::multiselect(
            "Which components would you like to install?",
            true,
            manifest
                .items
                .values()
                .map(|item| (item.name.as_str(), item.description.as_str())),
        )?;
        let picked = HashSet::<_>::from_iter(picked);
        return Ok(manifest
            .items
            .keys()
            .enumerate()
            .filter(|(i, _)| picked.contains(i))
            .map(|(_, n)| n.clone())
            .collect());
    }
    let names: IndexSet<_> = request.names.iter().map(String::as_str).collect();
    let unknown = names
        .iter()
        .copied()
        .filter(|s| !manifest.items.contains_key(*s))
        .collect::<Vec<_>>();
    if !unknown.is_empty() {
        return Err(Error::validation(format!(
            "Unknown components: {}",
            unknown.join(", ")
        )).hint("Run regpick list <registry> to check names or regpick add to choose interactively."));
    }
    Ok(manifest
        .items
        .keys()
        .filter(|n| names.contains(n.as_str()))
        .cloned()
        .collect())
}

fn surviving<'a>(
    items: &[&'a crate::registry::Item],
    roots: &[String],
    skipped: &HashMap<String, Vec<String>>,
    installed: &Installed<'_>,
) -> Result<Vec<&'a str>> {
    let available = items
        .iter()
        .copied()
        .filter(|item| {
            item.files.is_empty() || item.files.len() != skipped.get(&item.name).map_or(0, Vec::len)
        })
        .collect::<Vec<_>>();
    if available.len() == items.len() {
        return Ok(available.iter().map(|item| item.name.as_str()).collect());
    }
    let names: HashSet<_> = available.iter().map(|item| item.name.as_str()).collect();
    let retained = installed
        .keys()
        .copied()
        .filter(|name| !names.contains(name))
        .collect();
    let graph = Graph::new(
        available
            .iter()
            .map(|item| (item.name.as_str(), item.registry_dependencies.as_slice())),
    );
    let walk = graph.walk(
        roots.iter().filter_map(|s| names.get(s.as_str()).copied()),
        &retained,
    );
    walk.reject_cycle()?;
    if !walk.missing.is_empty() {
        let missing: IndexSet<_> = walk.missing.iter().map(|(_, d)| *d).collect();
        return Err(Error::validation(format!(
            "Required registry components were skipped and are not installed: {}. Review their files with --overwrite --diff before retrying.",
            missing.into_iter().collect::<Vec<_>>().join(", ")
        )));
    }
    Ok(walk.ordered)
}

struct Planner<'a, 'b> {
    request: &'a Request<'a>,
    reader: Reader<'a>,
    config: &'b Config,
    aliases: Aliases<'b>,
    inputs: &'b mut Inputs,
    previous: &'b State,
    owners: Owners<'b>,
    skipped: &'b mut Vec<String>,
    changes: &'b mut Vec<Change>,
    external: Vec<serde_json::Value>,
    layout: Option<shadcn::Layout>,
}

impl Planner<'_, '_> {
    fn namespaced(
        &mut self,
        source: &str,
        names: &[String],
        candidate: Option<Candidate>,
    ) -> Result<()> {
        let installed = self.owners.registries.get(SHADCN);
        let retained = installed
            .into_iter()
            .flat_map(|m| m.keys().copied())
            .filter(|n| self.request.kind == Kind::Update && self.request.excludes(SHADCN, n))
            .collect();
        let selection;
        let names = if namespace(source) && names.is_empty() && !self.request.args.has("all") {
            let index = shadcn::load(
                &mut self.reader,
                source,
                shadcn::Query {
                    index_only: true,
                    ..Default::default()
                },
                |_| None,
            )?;
            selection = choose(&index.manifest, self.request)?;
            if selection.is_empty() {
                return Ok(());
            }
            selection.as_slice()
        } else {
            names
        };
        let query = shadcn::Query {
            names,
            retained,
            candidate,
            index_only: false,
        };
        let response = shadcn::load(&mut self.reader, source, query, |name| {
            let key = *installed?.get(name)?;
            self.previous.components.get(key)
        })?;
        self.layout = response.layout;
        self.external = response.external;
        self.group(response.manifest, response.roots)
    }

    fn group(&mut self, mut manifest: Manifest, roots: Vec<String>) -> Result<()> {
        let request = self.request;
        let args = request.args;
        let root = &args.root;
        let update = request.kind == Kind::Update;
        let installed = self
            .owners
            .registries
            .remove(&source_id(root, &manifest.source)?)
            .unwrap_or_default();
        let excluded = |name: &str| update && request.excludes(&manifest.source, name);
        let retained = installed.keys().copied().filter(|n| excluded(n)).collect();
        for name in &roots {
            if !manifest.items.contains_key(name) {
                return Err(Error::new(
                    "RegistryError",
                    format!("Cannot update {name}: missing from {}.", manifest.source),
                ));
            }
        }
        let items = manifest.ordered(&roots, &retained)?;
        if let Some(item) = items.iter().find(|i| excluded(&i.name)) {
            return Err(Error::validation(format!(
                "Excluded component {} is required but not installed from {}.",
                item.name, manifest.source
            )));
        }
        let policy = if args.has("overwrite") {
            OverwritePolicy::Overwrite
        } else if request.kind == Kind::Add {
            self.config.install.overwrite_policy
        } else {
            OverwritePolicy::Prompt
        };
        let writes = destination::plan(root, self.config, items.iter().copied(), [])?;
        let prior_skips = installed
            .iter()
            .flat_map(|(name, key)| {
                self.previous.components[*key]
                    .skipped()
                    .iter()
                    .map(move |s| (*name, s.as_str()))
            })
            .collect::<HashSet<_>>();
        let mut skipped: HashMap<String, Vec<String>> = HashMap::new();
        let mut remaining = vec![];
        for dest in writes {
            let name = &dest.item.name;
            let ignored = prior_skips.contains(&(name.as_str(), dest.path.as_str()));
            if update && ignored {
                skipped.entry(name.clone()).or_default().push(dest.path);
                continue;
            }
            let before = dest.location.hash()?;
            if request.kind == Kind::Add
                && policy != OverwritePolicy::Overwrite
                && ((before.is_some() && policy == OverwritePolicy::Skip)
                    || (before.is_none() && ignored))
            {
                self.inputs.skip(
                    &root.join(&dest.path).clean(),
                    &dest.location.resolved,
                    before,
                )?;
                self.skipped.push(dest.path.clone());
                skipped.entry(name.clone()).or_default().push(dest.path);
                continue;
            }
            remaining.push((dest, before));
        }
        let ordered = if request.kind == Kind::Add && !skipped.is_empty() {
            surviving(&items, &roots, &skipped, &installed)?
        } else {
            items.iter().map(|i| i.name.as_str()).collect()
        };
        let mut files: IndexMap<_, Vec<File>> = ordered
            .into_iter()
            .map(|name| (name.to_owned(), vec![]))
            .collect();
        let transforms = self.reader.plugins.has_transforms();
        let kept: HashSet<_> = if transforms {
            installed
                .values()
                .flat_map(|key| &self.previous.components[*key].files)
                .filter(|f| {
                    f.extra
                        .get("shadcnTransform")
                        .is_some_and(|t| t["useClient"] == "keep")
                })
                .map(|f| f.path.as_str())
                .collect()
        } else {
            HashSet::new()
        };
        remaining.retain(|(dest, _)| files.contains_key(&dest.item.name));
        let jobs = remaining
            .into_iter()
            .map(|(dest, before)| (dest.item, dest.file, (dest, before)));
        let history = self.reader.history;
        self.reader.files(jobs, |item, _, (dest, before), raw| {
            let group = files.get_mut(&item.name).expect("retained item");
            let raw = if let Some(prefix) = &dest.file.directive
                && kept.contains(dest.path.as_str())
            {
                format!("{prefix}{raw}").into()
            } else {
                raw
            };
            let content = self.aliases.apply(raw, &dest.path)?;
            let original = if request.kind == Kind::Track
                && !installed.contains_key(dest.item.name.as_str())
            {
                history
                    .map(|tree| tree.hash(Path::new(&dest.path)))
                    .transpose()?
                    .flatten()
            } else {
                None
            };
            let mut file = File::new(dest.path, dest.location, before, content);
            file.original = original;
            if !transforms {
                file.directive = dest.file.directive.clone();
            }
            group.push(file);
            Ok(())
        })?;
        self.reader.plugins.transform(&mut files)?;
        let selected: HashSet<_> = roots.into_iter().collect();
        for (name, files) in files {
            let item = manifest.items.swap_remove(&name).expect("ordered item");
            let prior = installed.get(name.as_str()).copied();
            let input = Materialized {
                item,
                key: prior
                    .map(str::to_owned)
                    .unwrap_or_else(|| self.owners.key(&name)),
                files,
                skipped: skipped.remove(&name).unwrap_or_default(),
                root: selected.contains(&name),
            };
            self.changes.push(input.plan(
                &manifest.source,
                prior.map(|key| &self.previous.components[key]),
                request,
                policy == OverwritePolicy::Overwrite,
            )?);
        }
        Ok(())
    }

    fn updates(&mut self) -> Result<Option<String>> {
        let request = self.request;
        let root = &request.args.root;
        if self.previous.components.is_empty()
            && (request.args.has("candidate") || !request.filtered())
        {
            return Ok(None);
        }
        let filter = Filter {
            names: &request.names,
            exclude: &request.exclude,
            registry: request.registry(),
        };
        let selected = filter.select(root, self.previous, self.config)?;
        let mut groups = IndexMap::<String, (&str, Vec<String>)>::new();
        for key in selected {
            let record = &self.previous.components[&key];
            let Some(source) = &record.source else {
                continue;
            };
            groups
                .entry(source_id(root, source)?)
                .or_insert_with(|| (source, vec![]))
                .1
                .push(record.name.clone());
        }
        let mut candidate = None;
        let mut id = None;
        if let Some(path) = request.args.value("candidate") {
            let scope = request.registry().unwrap_or_default();
            if groups.len() != 1
                || scope.is_empty()
                || (groups.contains_key(SHADCN) && !namespace(scope))
            {
                return Err(Error::validation(
                    "A candidate requires a preview scoped to one installed registry. Specify --registry.",
                ));
            }
            let mut data = Candidate::read(root, path)?;
            data.check(scope)?;
            data.scope = Some(scope.to_owned());
            id = Some(data.id.clone());
            candidate = Some(data);
        }
        for (source, roots) in groups.into_values() {
            if source == SHADCN {
                self.namespaced(source, &roots, candidate.take())?;
                continue;
            }
            let mut manifest = match candidate.take() {
                Some(c) => c.manifest(source, &mut self.reader.plugins)?,
                None => self.reader.manifest(source)?,
            };
            // Existing records bind the first installed spelling of a registry.
            manifest.source = source.into();
            self.group(manifest, roots)?;
        }
        Ok(id)
    }
}

impl Session {
    pub fn load(request: &Request<'_>) -> Result<Self> {
        Self::with_history(request, None)
    }

    pub fn with_history(
        request: &Request<'_>,
        history: Option<&crate::history::Tree>,
    ) -> Result<Self> {
        let root = &request.args.root;
        let mut inputs = Inputs::default();
        let historical = history.map(Config::historical).transpose()?.flatten();
        let (mut config, plugins) = if request.args.isolated {
            (Config::default(), crate::plugins::Plugins::default())
        } else {
            Config::load(root, &mut inputs)?
        };
        if let Some(resolve) = historical {
            config.resolve = resolve;
        }
        let previous = State::load(root)?;
        let mut changes = vec![];
        let mut skipped = vec![];
        let mut planner = Planner {
            request,
            reader: Reader::new(request.args, plugins)?,
            config: &config,
            inputs: &mut inputs,
            previous: &previous.state,
            owners: Owners::new(root, &previous.state)?,
            aliases: Aliases::new(&config.resolve.aliases),
            changes: &mut changes,
            skipped: &mut skipped,
            external: vec![],
            layout: None,
        };
        planner.reader.history = history;
        let candidate = if let Some(source) = request.source {
            let source = config.source(source);
            if shadcn::matches(source) {
                planner.namespaced(source, &request.names, None)?;
            } else {
                let manifest = planner.reader.manifest(source)?;
                let roots = choose(&manifest, request)?;
                planner.group(manifest, roots)?;
            }
            None
        } else {
            planner.updates()?
        };
        let layout = planner.layout;
        let external = planner.external;
        planner.inputs.absorb(planner.reader.inputs)?;
        Ok(Self {
            plugins: planner.reader.plugins,
            previous,
            config,
            inputs,
            changes,
            skipped,
            candidate,
            layout,
            external,
            decisions: vec![],
        })
    }

    pub fn reason(&self, request: &Request<'_>) -> Option<&'static str> {
        if self.changes.iter().any(|change| change.changed) {
            return None;
        }
        if request.kind == Kind::Update && self.previous.state.components.is_empty() {
            return Some("no_components");
        }
        if self.changes.is_empty() {
            Some("no_selection")
        } else {
            Some("no_updates")
        }
    }

    pub fn select_updates(&mut self, request: &Request<'_>) -> Result<()> {
        if request.kind != Kind::Update
            || request.mode != Mode::Apply
            || request.filtered()
            || request.args.has("yes")
            || request.args.has("all")
            || request.expected.is_some()
            || self.reason(request).is_some()
        {
            return Ok(());
        }
        if !request.interactive {
            return Err(Error::validation(
                "Select updates by name or use --all or --yes in a non-interactive terminal.",
            ));
        }
        let updates = self
            .changes
            .iter()
            .enumerate()
            .filter(|(_, c)| c.changed)
            .map(|(i, c)| (i, format!("{} ({})", c.item.name, c.source)))
            .collect::<Vec<_>>();
        let guided = request.guided_update();
        if guided {
            let mut merges = 0;
            let mut conflicts = 0;
            let mut missing = 0;
            for file in updates.iter().flat_map(|(i, _)| &self.changes[*i].files) {
                merges += usize::from(file.merged.is_some());
                conflicts += usize::from(file.conflict());
                missing += usize::from(file.issue == Some(crate::merge::Issue::MissingBase));
            }
            output::line!(
                "Available updates for {} component(s). {merges} automatic merge(s), {conflicts} file conflict(s).",
                updates.len()
            );
            if missing > 0 {
                output::line!(
                    "Missing verified originals for {missing} file(s). Run regpick doctor --bases to investigate before replacing local edits."
                );
            }
        }
        let picks = prompt::multiselect(
            "Select components to update, including their required dependencies",
            true,
            updates.iter().map(|(i, name)| {
                let files = &self.changes[*i].files;
                let hint = if guided && files.iter().any(|f| f.conflict()) {
                    "Review file conflicts"
                } else if guided && files.iter().any(|f| f.merged.is_some()) {
                    "Includes automatic merges"
                } else {
                    ""
                };
                (name.as_str(), hint)
            }),
        )?;
        for change in &mut self.changes {
            change.root = false;
        }
        for index in picks {
            self.changes[updates[index].0].root = true;
        }
        self.prune(request.kind, &HashSet::new())
    }

    /// Keep the smallest dependency-closed set containing every remaining
    /// feasible root. State validation checks providers outside this proposal.
    pub fn prune(&mut self, kind: Kind, skipped: &HashSet<String>) -> Result<()> {
        use regpick_policy::scope::{ScopeRow, select_scope};

        let indices: HashMap<_, _> = self
            .changes
            .iter()
            .enumerate()
            .map(|(i, c)| ((c.source.as_str(), c.item.name.as_str()), i))
            .collect();
        let count = self
            .changes
            .iter()
            .map(|c| c.item.registry_dependencies.len())
            .sum();
        let mut edges = Vec::with_capacity(count);
        let mut rows = Vec::with_capacity(self.changes.len());
        for change in &self.changes {
            edges.extend(change.item.registry_dependencies.iter().filter_map(|dep| {
                indices
                    .get(&(change.source.as_str(), dep.as_str()))
                    .copied()
            }));
            rows.push(ScopeRow {
                end: edges.len(),
                requested: change.root,
                skipped: skipped.contains(&change.key),
            });
        }
        let keep = select_scope(&rows, &edges).ok_or_else(|| {
            Error::validation("Invalid dependency order in the proposed changes.")
        })?;
        let mut flags = keep.into_iter();
        let mut removed = Vec::new();
        self.changes.retain_mut(|change| {
            let include = flags.next().expect("scope flag");
            if !include && !skipped.is_empty() && change.changed {
                removed.push(std::mem::take(&mut change.item.name));
            }
            include
        });
        if !removed.is_empty() {
            let label = if kind == Kind::Update {
                "updates"
            } else {
                "components"
            };
            output::line!("Skipped {label}: {}", prompt::label(&removed.join(", ")));
        }
        Ok(())
    }
}
