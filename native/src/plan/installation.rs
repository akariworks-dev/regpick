//! Build the complete proposed state first. Check ownership, package
//! requirements and the dependency graph against that mixed state.
use super::request::{Kind, Mode, Request};
use super::session::Session;
use crate::bases::{self, Storage};
use crate::documents::{Answers, Documents, Question, Review, Scope};
use crate::error::{Error, Result};
use crate::graph::Installed;
use crate::imports;
use crate::layout::{Access, Layout};
use crate::lock::ProjectLock;
use crate::packages::{self, Execution, Resolution};
use crate::paths::{BASES, LOCKFILE, file_hash};
use crate::state::State;
use crate::transaction::{Operation, PackageIo, Target, Transition};
use chrono::{SecondsFormat, Utc};
use indexmap::IndexSet;
use path_clean::PathClean;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

#[derive(Default)]
pub struct Originals {
    portable: HashMap<String, Arc<str>>,
    private: HashMap<String, Arc<str>>,
}

impl Originals {
    pub fn collect(root: &Path, session: &mut Session) -> Result<Self> {
        let mut originals = Self::default();
        let mut retained = vec![];
        for change in &session.changes {
            let shared = Storage::from(&change.record) == Storage::Portable;
            let store = if shared {
                &mut originals.portable
            } else {
                &mut originals.private
            };
            let mut tracked = change
                .record
                .files
                .iter()
                .map(|f| (f.path.as_str(), f))
                .collect::<HashMap<_, _>>();
            for file in &change.files {
                if tracked.get(file.path.as_str()).and_then(|f| f.digest()) == Some(file.incoming) {
                    store.insert(hex::encode(file.incoming), file.content.clone());
                    tracked.remove(file.path.as_str());
                }
            }
            if shared && !tracked.is_empty() {
                retained.extend(
                    change
                        .record
                        .files
                        .iter()
                        .filter(|f| tracked.contains_key(f.path.as_str())),
                );
            }
        }
        let mut seen = HashSet::new();
        for file in retained {
            let missing = || {
                Error::validation(format!(
                    "Missing verified portable base for skipped tracked file {}. Restore the original or review regpick update --portable --diff before retrying.",
                    file.path
                ))
            };
            let key = file.hash.as_ref().ok_or_else(missing)?;
            if originals.portable.contains_key(key) || !seen.insert(key) {
                continue;
            }
            if !Storage::Portable.available(root, key)? {
                return Err(missing());
            }
            let path = root.join(BASES).join(key);
            session.inputs.skip(&path, &path, file.digest())?;
        }
        Ok(originals)
    }

    pub fn save(&self, root: &Path, private: bool) -> Result<()> {
        for (key, content) in &self.portable {
            Storage::Portable.save(root, key, content)?;
        }
        if private {
            self.save_private(root)?;
        }
        Ok(())
    }

    pub fn private_count(&self) -> usize {
        self.private.len()
    }

    pub fn save_private(&self, root: &Path) -> Result<usize> {
        for (key, content) in &self.private {
            Storage::Private.save(root, key, content)?;
        }
        Ok(self.private.len())
    }
}

/// Why no component needs a write, after selection and conflict resolution.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub(super) enum Unchanged {
    #[serde(rename = "no_components")]
    EmptyProject,
    #[serde(rename = "no_selection")]
    EmptySelection,
    #[serde(rename = "no_updates")]
    UpToDate,
}

pub struct Prepared {
    pub session: Session,
    pub(super) unchanged: Option<Unchanged>,
    pub next: State,
    pub targets: Vec<Target>,
    pub documents: Documents,
    pub resolution: Resolution,
    declarations: Option<HashMap<String, String>>,
    pub execution: Execution,
    pub originals: Originals,
    pub id: Option<regpick_policy::Digest>,
}

impl Prepared {
    pub(super) fn proposal(&self) -> crate::interaction::Proposal<'_> {
        crate::interaction::Proposal {
            id: self.id,
            changes: &self.session.changes,
            skipped: &self.session.skipped,
            candidate: self.session.candidate.as_deref(),
            external: &self.session.external,
            packages: &self.resolution.packages,
            warnings: &self.resolution.warnings,
        }
    }

    pub fn build(session: Session, request: &Request<'_>) -> Result<Self> {
        Self::prepare(session, request, None)
    }

    pub(super) fn reviewed(
        session: Session,
        request: &Request<'_>,
        answers: &Answers,
    ) -> Result<Self> {
        Self::prepare(session, request, Some(answers))
    }

    fn prepare(
        mut session: Session,
        request: &Request<'_>,
        answers: Option<&Answers>,
    ) -> Result<Self> {
        loop {
            let mut plan = Self::propose(session, request, answers)?;
            let Some(owner) = plan.documents.skip else {
                plan.session.plugins.finish();
                return Ok(plan);
            };
            // A skipped owner invalidates the entire previous set of
            // document choices, including dependent and orphan claims.
            session = plan.session;
            let count = session.changes.len();
            session.prune(request, &HashSet::from([owner]))?;
            if session.changes.len() >= count {
                return Err(Error::validation("Unavailable document conflict answer."));
            }
        }
    }

    fn next(session: &Session) -> (State, IndexSet<String>) {
        let mut next = session.previous.state.clone();
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut changed = IndexSet::new();
        for change in &session.changes {
            if change.changed {
                let mut record = change.record.clone();
                record.installed_at = now.clone();
                changed.insert(change.key.clone());
                next.components.insert(change.key.clone(), record);
            }
        }
        (next, changed)
    }

    fn layout(root: &Path, session: &Session, next: &State) -> Result<(Layout, Layout)> {
        let access = Access::Install {
            allow_outside: session.config.install.allow_outside_project,
        };
        let previous = Layout::read(root, &session.previous.state, access)?;
        let layout = Layout::read(root, next, access)?;
        layout.check_transfer(&previous)?;
        layout.check_next(next)?;
        Ok((previous, layout))
    }

    pub(super) fn has_documents(session: &Session) -> bool {
        session.changes.iter().any(|change| {
            change.changed
                && (change.record.has_members()
                    || session
                        .previous
                        .state
                        .components
                        .get(&change.key)
                        .is_some_and(|r| r.has_members()))
        })
    }

    /// Inspect only shared members. Package resolution and import checks
    /// must wait until the user has selected the final set of owners.
    pub(super) fn questions(root: &Path, session: &Session) -> Result<Vec<Question>> {
        if !Self::has_documents(session) {
            return Ok(vec![]);
        }
        let (next, changed) = Self::next(session);
        let (_, layout) = Self::layout(root, session, &next)?;
        let scope = Scope::Install {
            changed: &changed,
            access: &session.config.install,
            review: Review::Conflicts,
        };
        Ok(Documents::plan(
            root,
            &session.previous.state,
            &next,
            scope,
            &layout,
            &mut vec![],
        )?
        .questions)
    }

    fn propose(session: Session, request: &Request<'_>, answers: Option<&Answers>) -> Result<Self> {
        let args = request.args;
        let root = &args.root;
        let (next, changed) = Self::next(&session);
        let targets = session
            .changes
            .iter()
            .flat_map(|change| change.files.iter().map(|f| f.target(change.changed)))
            .collect();
        let unchanged = changed.is_empty().then(|| {
            if request.kind == Kind::Update && session.previous.state.components.is_empty() {
                Unchanged::EmptyProject
            } else if session.changes.is_empty() {
                Unchanged::EmptySelection
            } else {
                Unchanged::UpToDate
            }
        });
        let mut prepared = Self {
            session,
            unchanged,
            next,
            targets,
            documents: Documents::default(),
            resolution: Resolution::default(),
            declarations: None,
            originals: Originals::default(),
            id: None,
            execution: Execution::None,
        };
        let session = &mut prepared.session;
        if prepared.unchanged.is_some() {
            if request.mode == Mode::Apply && request.save_base {
                prepared.originals = Originals::collect(root, session)?;
            }
            return Ok(prepared);
        }

        let (previous, layout) = Self::layout(root, session, &prepared.next)?;
        let review = match request.mode {
            _ if answers.is_some_and(|a| !a.is_empty()) => {
                Review::Resolved(answers.expect("member choices"))
            }
            Mode::Conflicts => Review::Conflicts,
            Mode::Apply
                if request.interactive
                    && !args.approved
                    && (request.kind == Kind::Add || request.guided_update()) =>
            {
                Review::Interactive(args.ui())
            }
            _ => Review::Strict,
        };
        let scope = Scope::Install {
            changed: &changed,
            access: &session.config.install,
            review,
        };
        prepared.documents = Documents::plan(
            root,
            &session.previous.state,
            &prepared.next,
            scope,
            &layout,
            &mut prepared.targets,
        )?;
        session.decisions.append(&mut prepared.documents.decisions);
        if prepared.documents.skip.is_some() {
            return Ok(prepared);
        }
        prepared.documents.reconcile(&mut prepared.next);
        let mut known = HashSet::new();
        for change in &session.changes {
            for file in &change.files {
                if !known.insert(file.path.as_str()) {
                    return Err(Error::validation(format!(
                        "Duplicate file target: {}.",
                        file.path
                    )));
                }
                if let Some(location) = layout.locations.get(&file.path)
                    && (location.resolved != file.resolved
                        || layout.owner(&location.resolved) != Some(&change.key))
                {
                    return Err(Error::validation(format!(
                        "Invalid file ownership for {}.",
                        file.path
                    )));
                }
            }
        }
        for path in previous.locations.keys().chain(layout.locations.keys()) {
            if known.insert(path.as_str()) {
                session.inputs.exists(&root.join(path).clean())?;
            }
        }
        if request.mode != Mode::Conflicts {
            prepared.originals = Originals::collect(root, session)?;
            let namespaced = session
                .changes
                .iter()
                .filter(|c| c.item.origin.adapter.as_ref() == "shadcn")
                .flat_map(|c| c.files.iter().map(|f| f.path.as_str()))
                .collect::<HashSet<_>>();
            imports::verify(
                root,
                &mut session.inputs,
                &prepared.targets,
                |path, value| {
                    if let Some(layout) = &session.layout
                        && namespaced.contains(path)
                    {
                        return layout.resolve(value);
                    }
                    Ok(None)
                },
            )?;
        }
        let graph = Installed::read(root, &prepared.next, Some(&changed))?;
        graph.validate()?;
        for record in &graph.required {
            for spec in record
                .dependencies
                .iter()
                .chain(&record.dev_dependencies)
                .flatten()
            {
                if !packages::valid(spec) {
                    return Err(Error::validation(format!(
                        "Invalid dependency specification in registry for {}: {}",
                        record.name,
                        json!(spec)
                    )));
                }
            }
        }
        let selection = packages::Selection::new(
            graph.required,
            session
                .changes
                .iter()
                .filter(|c| c.changed)
                .map(|c| &c.packages),
        );
        let (previous, resolution) = packages::project(
            root,
            &mut session.inputs,
            prepared.next.components.values(),
            &selection,
            &prepared.targets,
        )?;
        prepared.resolution = resolution;
        if request.mode == Mode::Apply {
            prepared.declarations = Some(previous.versions);
        }
        if request.mode == Mode::Conflicts {
            return Ok(prepared);
        }
        prepared.resolution.check()?;
        if args.no_install {
            packages::validate_targets(root, &prepared.targets)?;
        }
        if request.kind != Kind::Track
            && session.candidate.is_none()
            && (request.kind == Kind::Update || request.mode == Mode::Apply || answers.is_some())
        {
            prepared.execution = packages::prepare(
                args,
                &mut session.inputs,
                &prepared.resolution.packages,
                &prepared.targets,
                &session.config.install.package_manager,
                &mut session.plugins,
            )?;
            if request.kind == Kind::Update || answers.is_some() {
                prepared.id = Some(super::approval::id(&prepared, request));
            }
        }
        Ok(prepared)
    }

    pub fn check(&self, request: &Request<'_>) -> Result<()> {
        use regpick_policy::{ReviewAction, review_plan};
        match review_plan(
            request.mode == Mode::Apply,
            self.session.candidate.is_some(),
            request.args.typecheck.then_some(false),
            request.expected,
            self.id,
        ) {
            ReviewAction::Inspect | ReviewAction::ShowId => {
                return Err(Error::validation("Candidates are read-only."));
            }
            ReviewAction::Stale => {
                return Err(Error::validation(
                    "The update no longer matches --expect-plan. Review a new update --diff before applying changes.",
                ));
            }
            ReviewAction::Continue => {}
        }
        let mut conflicts = vec![];
        let mut hints = IndexSet::new();
        for change in self.session.changes.iter().filter(|c| c.changed) {
            for file in change.files.iter().filter(|f| f.conflict()) {
                conflicts.push(file.description());
                hints.insert(file.issue.map(|i|i.guidance()).unwrap_or("Review both versions with --diff. For updates, try --merge --diff to check for independent edits."));
            }
        }
        if !conflicts.is_empty() {
            let advice = hints.into_iter().collect::<Vec<_>>().join(" ");
            return Err(Error::validation(format!(
                "Local changes or untracked files conflict with registry files: {}. {advice} Use --overwrite only to discard the conflicting local versions.",
                conflicts.join(", ")
            )));
        }
        Ok(())
    }

    /// Best-effort originals are separate from bases explicitly required
    /// for the transaction. Only save incoming bytes for completed writes.
    pub fn cache_writes(&self, lock: &ProjectLock) -> Result<usize> {
        lock.idle()?;
        let mut saved = HashSet::new();
        for change in &self.session.changes {
            if !change.changed || change.record.portable_bases == Some(true) {
                continue;
            }
            for file in &change.files {
                if file.writes() && saved.insert(file.incoming) {
                    Storage::Private.save(
                        &lock.root,
                        &hex::encode(file.incoming),
                        &file.content,
                    )?;
                }
            }
        }
        Ok(saved.len())
    }

    pub fn required_bases(&self) -> Result<bases::Required<'_>> {
        bases::Required::from_records(self.session.changes.iter().map(|change| &change.record))
    }

    pub fn apply(
        &self,
        request: &Request<'_>,
        lock: &ProjectLock,
        install: Option<PackageIo>,
    ) -> Result<()> {
        self.check(request)?;
        let root = &lock.root;
        lock.idle()?;
        if let Err(mismatch) = self.session.inputs.verify(root) {
            // The input snapshot already covers the entire manifest. Reparse
            // only on mismatch, to distinguish a broken manifest from drift.
            if let Some(previous) = &self.declarations {
                let current =
                    packages::Declared::read(root, &mut crate::inputs::Inputs::default())?;
                if previous != &current.versions {
                    return Err(Error::validation(
                        "Project package declarations changed while planning. Retry the command.",
                    ));
                }
            }
            return Err(mismatch);
        }
        if file_hash(&root.join(LOCKFILE))? != self.session.previous.hash {
            return Err(Error::validation(
                "Project lockfile changed while planning. Retry the command.",
            ));
        }
        let required = self.required_bases()?;
        if request.save_base || !self.originals.portable.is_empty() {
            for target in &self.targets {
                target.verify(root, false)?;
            }
            self.originals.save(root, request.save_base)?;
            self.session.inputs.verify(root)?;
        }
        if self.unchanged.is_some() {
            return required.verify(root);
        }
        let operation = match request.kind {
            Kind::Update => Operation::Update,
            Kind::Add => Operation::Add,
            Kind::Track => return Err(Error::validation("Tracking cannot write source files.")),
        };
        Transition {
            operation,
            previous: self.session.previous.hash,
            next: &self.next,
            targets: &self.targets,
            bases: required,
            packages: install.map_or(&[][..], |_| self.execution.commands()),
        }
        .commit_with(lock, install.unwrap_or(PackageIo::Isolated))
    }
}
