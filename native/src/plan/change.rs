//! Compare a registry component against its prior claim and the working
//! tree. Keep incoming bytes separate from customized bytes to be written.
use super::request::{Kind, Request};
use crate::bases::{self, MergeBase, Storage};
use crate::error::{Error, Result};
use crate::hash::{digest, hash};
use crate::merge::{self, Issue};
use crate::packages::Packages;
use crate::paths::{Location, locate_with};
use crate::registry::Item;
use crate::state::{Record, TrackedFile};
use crate::transaction::{Mutation, Target};
use indexmap::IndexSet;
use regpick_policy::{Action, Base, Digest, classify};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug)]
pub struct File {
    pub path: String,
    pub(crate) resolved: PathBuf,
    external: bool,
    pub(crate) before: Option<Digest>,
    pub(crate) base: Base,
    pub(crate) incoming: Digest,
    pub(crate) original: Option<Digest>,
    pub(crate) directive: Option<Arc<str>>,
    pub(crate) transforms: Vec<bool>,
    pub(crate) needs_installation_commit: bool,
    pub(crate) content: Arc<str>,
    pub(crate) action: Action,
    pub(crate) merged: Option<Arc<str>>,
    pub issue: Option<Issue>,
    pub locations: Option<Box<merge::Locations>>,
    pub(crate) suggestion: Option<Box<super::jsx::Suggestion>>,
}

impl File {
    pub(crate) fn new(
        path: String,
        location: Location,
        before: Option<Digest>,
        content: Arc<str>,
    ) -> Self {
        Self {
            path,
            external: location.external(),
            resolved: location.resolved,
            before,
            base: Base::Untracked,
            incoming: digest(content.as_bytes()),
            original: None,
            directive: None,
            transforms: Vec::new(),
            needs_installation_commit: false,
            content,
            action: Action::Conflict,
            merged: None,
            issue: None,
            locations: None,
            suggestion: None,
        }
    }

    pub(crate) fn read(&self, root: &Path, limit: usize) -> Result<Option<String>> {
        let location = locate_with(root, &self.path, || Ok(self.external))?;
        let changed = || {
            Error::validation(format!(
                "Target changed while planning: {}. Retry the command.",
                self.path
            ))
        };
        if location.resolved != self.resolved || location.external() != self.external {
            return Err(changed());
        }
        let Some(file) = location.open()? else {
            return if self.before.is_some() {
                Err(changed())
            } else {
                Ok(Some(String::new()))
            };
        };
        let text = crate::hash::text::inspect(file, limit)?;
        if Some(text.digest) != self.before {
            return Err(changed());
        }
        Ok(text.bytes.map(|bytes| {
            String::from_utf8(bytes)
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
        }))
    }

    fn merge(&mut self, request: &Request<'_>, storage: Storage) -> Result<()> {
        self.issue = match (self.base, self.before) {
            (Base::Untracked, _) => Some(Issue::Untracked),
            (_, None) => Some(Issue::Deleted),
            (Base::Tracked(None), _) => Some(Issue::MissingBase),
            (Base::Tracked(Some(original)), Some(_)) => {
                let base = storage.for_merge(&request.args.root, &hex::encode(original))?;
                self.merge_verified(request, base)?
            }
        };
        Ok(())
    }

    fn merge_verified(&mut self, request: &Request<'_>, base: MergeBase) -> Result<Option<Issue>> {
        use regpick_merge::{Conflict, MAX_BYTES};

        if matches!(base, MergeBase::Missing) {
            return Ok(Some(Issue::MissingBase));
        }
        // Even when the original exceeds the limit, recheck all local
        // bytes against the digest captured during planning.
        let local = self.read(&request.args.root, MAX_BYTES)?;
        let (MergeBase::Text(base), Some(local)) = (base, local) else {
            return Ok(Some(Issue::Text(Conflict::TooLarge)));
        };
        let (result, locations) =
            merge::analyze(&base, &local, &self.content, request.report_positions())
            .map_err(|why| {
                let reason = match why {
                    regpick_merge::Aborted::Work => "work limit exceeded",
                    regpick_merge::Aborted::Deadline => "emergency timeout",
                };
                Error::validation(format!(
                    "Merge analysis interrupted for {} ({reason}). No plan was created. Review the file manually.", self.path
                ))
            })?;
        self.locations = locations;
        match result {
            Ok(text) => {
                if text == local {
                    self.action = Action::Sync;
                } else {
                    self.merged = Some(text.into());
                }
                Ok(None)
            }
            Err(issue) => {
                if issue == Issue::Text(Conflict::Overlap)
                    && request.args.diff
                    && self.path.rsplit_once('.').is_some_and(|(_, ext)| {
                        ext.eq_ignore_ascii_case("jsx") || ext.eq_ignore_ascii_case("tsx")
                    })
                {
                    self.suggestion =
                        super::jsx::suggest(&base, &local, &self.content).map(Box::new);
                }
                Ok(Some(issue))
            }
        }
    }

    pub fn is_merged(&self) -> bool {
        self.merged.is_some()
    }

    pub fn conflict(&self) -> bool {
        self.action == Action::Conflict && self.merged.is_none()
    }

    pub fn action(&self) -> &'static str {
        if self.merged.is_some() {
            return "merge";
        }
        match self.action {
            Action::Create => "create",
            Action::Replace => "replace",
            Action::Conflict => "conflict",
            Action::Preserve => "preserve",
            Action::Sync => "sync",
        }
    }

    pub(crate) fn planned(&self) -> &Arc<str> {
        self.merged.as_ref().unwrap_or(&self.content)
    }

    pub fn writes(&self) -> bool {
        self.merged.is_some() || matches!(self.action, Action::Create | Action::Replace)
    }

    pub(crate) fn target(&self, changed: bool) -> Target {
        let write = changed && self.writes();
        Target {
            path: self.path.clone(),
            resolved: self.resolved.clone(),
            external: self.external,
            before: self.before,
            resource: "file",
            mutation: if write {
                Mutation::Write(self.planned().clone())
            } else {
                Mutation::Check
            },
        }
    }

    pub(crate) fn conflict_id(&self, kind: Kind, source: &str, component: &str) -> String {
        let prefix = if kind == Kind::Add {
            "regpick.add.conflict.v1"
        } else {
            "regpick.conflict.v1"
        };
        let previous = match self.base {
            Base::Untracked => None,
            Base::Tracked(digest) => digest.map(hex::encode),
        };
        hash(
            json!([
                prefix,
                source,
                component,
                self.path,
                self.resolved,
                previous,
                self.before.map(hex::encode),
                hex::encode(self.incoming),
                self.issue.map(Issue::name)
            ])
            .to_string(),
        )
    }

    pub fn has_overlap(&self) -> bool {
        self.issue == Some(Issue::Text(regpick_merge::Conflict::Overlap))
    }

    pub fn description(&self) -> String {
        if self.has_overlap()
            && let Some(sites) = &self.locations
        {
            return format!(
                "{} ({})",
                self.path,
                merge::overlap_reason(sites.review.as_ref())
            );
        }
        self.issue.map_or_else(
            || self.path.clone(),
            |issue| format!("{} ({})", self.path, issue.reason()),
        )
    }
}

pub struct Change {
    pub source: String,
    pub(crate) key: String,
    pub(crate) item: Item,
    pub files: Vec<File>,
    pub detached: Vec<String>,
    pub(crate) previous: bool,
    pub(crate) record: Record,
    pub(crate) packages: Packages,
    pub registry_dependencies: Option<Value>,
    pub changed: bool,
    pub(crate) root: bool,
}

impl Change {
    pub fn name(&self) -> &str {
        &self.item.name
    }

    pub fn portable_bases(&self) -> bool {
        self.record.portable_bases == Some(true)
    }
}

fn difference(values: &[String], previous: &[String]) -> Vec<String> {
    let set: HashSet<_> = previous.iter().collect();
    values
        .iter()
        .filter(|s| !set.contains(s))
        .cloned()
        .collect()
}

fn different(left: &[String], right: &[String]) -> bool {
    if left == right {
        return false;
    }
    let left: HashSet<_> = left.iter().collect();
    let right: HashSet<_> = right.iter().collect();
    left != right
}

pub struct Materialized {
    pub item: Item,
    pub key: String,
    pub root: bool,
    pub files: Vec<File>,
    pub skipped: Vec<String>,
}

impl Materialized {
    pub fn plan(
        mut self,
        source: &str,
        stored: Option<&Record>,
        request: &Request<'_>,
        overwrite: bool,
    ) -> Result<Change> {
        let root = &request.args.root;
        let add = request.kind != Kind::Update;
        let previous: HashMap<_, _> = stored
            .into_iter()
            .flat_map(|r| &r.files)
            .map(|f| (f.path.as_str(), f))
            .collect();
        let storage = stored.map(Storage::from).unwrap_or_default();
        let portable = storage == Storage::Portable;
        let mut tracked = Vec::with_capacity(self.files.len() + self.skipped.len());
        let mut original_missing = false;
        for file in &mut self.files {
            let old = previous.get(file.path.as_str()).copied();
            let mut extra = old.map(|f| f.extra.clone()).unwrap_or_default();
            if let Some(prefix) = file.directive.take() {
                let recorded = extra
                    .get("shadcnTransform")
                    .is_some_and(|t| t["useClient"] == "keep");
                let variant = old.is_none() && request.kind == Kind::Track && file.before.is_some();
                if recorded || variant {
                    let retained = format!("{prefix}{}", file.content);
                    let hash = digest(&retained);
                    if recorded || file.original == Some(hash) {
                        file.incoming = hash;
                        file.content = retained.into();
                        if !recorded {
                            extra.insert("shadcnTransform".into(), json!({"useClient":"keep"}));
                        }
                    } else if request.args.from.is_none() && file.before == Some(hash) {
                        file.needs_installation_commit = true;
                    }
                }
            }
            let base = old.map_or(Base::Untracked, |f| Base::Tracked(f.digest()));
            file.base = base;
            file.action = classify(base, file.before, file.incoming, add, overwrite);
            if !add && request.merge() && file.conflict() {
                file.merge(request, storage)?;
            }
            let key = hex::encode(file.incoming);
            if (request.kind != Kind::Track || stored.is_none())
                && (portable || request.args.portable)
            {
                if bases::sensitive(&file.path, &file.content) {
                    return Err(Error::validation(format!(
                        "Refusing to store a sensitive portable base for {}.",
                        file.path
                    )));
                }
                original_missing |= !Storage::Portable.available(root, &key)?;
            }
            tracked.push(TrackedFile {
                path: file.path.clone(),
                hash: Some(key),
                extra,
            });
        }
        let skipped: HashSet<_> = self.skipped.iter().collect();
        if let Some(prior) = stored {
            tracked.extend(
                prior
                    .files
                    .iter()
                    .filter(|f| skipped.contains(&f.path))
                    .cloned(),
            );
        }
        let paths: HashSet<_> = tracked.iter().map(|f| f.path.as_str()).collect();
        let detached = stored
            .into_iter()
            .flat_map(|r| &r.files)
            .filter(|f| !paths.contains(f.path.as_str()))
            .map(|f| f.path.clone())
            .collect();
        let skipped: IndexSet<_> = stored
            .into_iter()
            .flat_map(Record::skipped)
            .chain(&self.skipped)
            .filter(|s| !paths.contains(s.as_str()))
            .cloned()
            .collect();
        let item = self.item;
        let old_dependencies = stored
            .and_then(|r| r.dependencies.as_deref())
            .unwrap_or_default();
        let old_dev = stored
            .and_then(|r| r.dev_dependencies.as_deref())
            .unwrap_or_default();
        let old_registry = stored.and_then(|r| r.registry_dependencies.as_deref());
        let new_registry = if stored.is_some() {
            old_registry.is_none_or(|old| different(old, &item.registry_dependencies))
        } else {
            !item.registry_dependencies.is_empty()
        };
        let registry_dependencies = new_registry
            .then(|| json!({"current":old_registry,"planned":item.registry_dependencies}));
        let packages = Packages {
            dependencies: difference(&item.dependencies, if add { &[] } else { old_dependencies }),
            dev_dependencies: difference(&item.dev_dependencies, if add { &[] } else { old_dev }),
        };
        let version = item
            .version
            .clone()
            .or_else(|| stored.and_then(|r| r.version.clone()))
            .unwrap_or_else(|| "0.0.0".into());
        let skipped_paths: Vec<_> = skipped.into_iter().collect();
        let (properties_changed, json_properties) = crate::documents::model::propose(
            stored.map(Record::properties).unwrap_or_default(),
            &item.json_properties,
        );
        let (variables_changed, css_variables) = crate::documents::model::propose(
            stored.map(Record::variables).unwrap_or_default(),
            &item.css_variables,
        );
        let mut changed = properties_changed
            || variables_changed
            || stored.is_none()
            || (add
                && ((item.json_properties.is_empty() && item.css_variables.is_empty())
                    || self.files.iter().any(|f| f.action != Action::Preserve)
                    || !item.dependencies.is_empty()
                    || !item.dev_dependencies.is_empty()))
            || previous.len() != tracked.len()
            || tracked.iter().any(|f| {
                f.hash.is_none()
                    || previous
                        .get(f.path.as_str())
                        .is_none_or(|p| p.hash != f.hash)
            })
            || version != stored.and_then(|r| r.version.as_deref()).unwrap_or("0.0.0")
            || different(&item.dependencies, old_dependencies)
            || different(&item.dev_dependencies, old_dev)
            || new_registry
            || different(
                &skipped_paths,
                stored.map(Record::skipped).unwrap_or_default(),
            );
        let mut record = Record {
            name: item.name.clone(),
            version: Some(version),
            source: Some(source.to_owned()),
            installed_at: stored.map(|r| r.installed_at.clone()).unwrap_or_default(),
            files: tracked,
            json_properties,
            css_variables,
            skipped_paths: Some(skipped_paths),
            dependencies: Some(item.dependencies.clone()),
            dev_dependencies: Some(item.dev_dependencies.clone()),
            registry_dependencies: Some(item.registry_dependencies.clone()),
            portable_bases: stored.and_then(|r| r.portable_bases),
            extra: stored.map(|r| r.extra.clone()).unwrap_or_default(),
        };
        if source == crate::selection::SHADCN {
            record.extra.swap_remove("shadcnImports");
            if let Some(choices) = &item.shadcn_imports {
                record.extra.insert("shadcnImports".into(), choices.clone());
            }
        }
        if request.args.portable && (request.kind != Kind::Track || stored.is_none()) {
            changed |= !portable || original_missing;
            record.portable_bases = Some(true);
        }
        Ok(Change {
            source: source.into(),
            key: self.key,
            item,
            files: self.files,
            detached,
            previous: stored.is_some(),
            record,
            packages,
            registry_dependencies,
            changed,
            root: self.root,
        })
    }
}
