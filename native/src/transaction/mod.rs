//! Apply an already reviewed set of targets. This module owns the only
//! path from component changes to disk. It never loads registry content.
mod guard;
mod journal;
mod recover;

pub use recover::{begin, begin_command};

use crate::atomic;
use crate::error::{Error, Result};
use crate::hash::{digest, hash};
use crate::json::unique;
use crate::lock::ProjectLock;
use crate::paths::{LOCKFILE, locate_with, read_regular, slashes};
use crate::state::State;
use guard::Batch;
use indexmap::IndexMap;
use journal::{Backup, Journal, invalid};
use regpick_policy::{Digest, JournalTarget, Step, journal_target, next};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Add,
    Update,
    Remove,
}

impl Operation {
    pub fn name(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Update => "update",
            Self::Remove => "remove",
        }
    }
}

#[derive(Clone, Debug)]
pub enum Mutation {
    Check,
    Write(Arc<str>),
    Delete { mode: u32 },
}

#[derive(Clone, Debug)]
pub struct Target {
    pub path: String,
    pub resolved: PathBuf,
    pub external: bool,
    pub before: Option<Digest>,
    pub mutation: Mutation,
    pub resource: &'static str,
}

impl Target {
    pub fn after(&self) -> Option<Digest> {
        match &self.mutation {
            Mutation::Check => self.before,
            Mutation::Write(text) => Some(digest(text.as_bytes())),
            Mutation::Delete { .. } => None,
        }
    }

    fn location(&self, root: &Path) -> Result<()> {
        let current = locate_with(root, &self.path, || Ok(self.external))?;
        if current.external() != self.external
            || current.resolved != self.resolved
            || current.blocked_by.is_some()
        {
            return Err(Error::validation(format!(
                "Target changed while planning: {}. Retry the command.",
                self.path
            )));
        }
        Ok(())
    }

    pub(crate) fn verify(&self, root: &Path, after: bool) -> Result<()> {
        self.location(root)?;
        let phase = if after { "writing" } else { "planning" };
        atomic::require_hash(
            &self.resolved,
            if after { self.after() } else { self.before },
            &format!(
                "Target changed while {phase}: {}. Retry the command.",
                self.path
            ),
        )
    }

    fn apply(&self, lock: &ProjectLock, guard: &Batch<'_>) -> Result<()> {
        let verify = || {
            guard.verify()?;
            self.location(&lock.root)
        };
        match &self.mutation {
            Mutation::Check => Ok(()),
            Mutation::Write(bytes) => {
                verify()?;
                let dir = self.resolved.parent().ok_or_else(invalid)?;
                let anchor = if self.external {
                    dir.ancestors().last().ok_or_else(invalid)?
                } else {
                    &lock.root
                };
                atomic::ensure_dirs(anchor, dir, false)?;
                atomic::publish(&self.resolved, bytes.as_bytes(), self.before, None, verify)
            }
            Mutation::Delete { mode } => atomic::remove(
                &self.resolved,
                self.before.ok_or_else(invalid)?,
                Some(*mode),
                verify,
            ),
        }
    }
}

#[derive(Clone, Debug, Serialize, serde::Deserialize)]
pub struct PackageCommand {
    pub command: String,
    pub args: Vec<String>,
}

impl PackageCommand {
    fn run(&self, root: &Path) -> Result<()> {
        let status = Command::new(&self.command)
            .args(&self.args)
            .current_dir(root)
            .status();
        if !status.is_ok_and(|s| s.success()) {
            return Err(Error::new(
                "InstallError",
                format!(
                    "Package installation failed: {}. Check your package manager and retry.",
                    self.command
                ),
            ));
        }
        Ok(())
    }
}

pub struct Transition<'a> {
    pub operation: Operation,
    pub previous: Option<Digest>,
    pub next: &'a State,
    pub targets: &'a [Target],
    pub packages: &'a [PackageCommand],
    pub bases: crate::bases::Required<'a>,
}

fn encode(state: &State, root: &Path) -> Result<Vec<u8>> {
    if !state.valid() {
        return Err(invalid());
    }
    state.index(root)?;
    serde_json::to_vec_pretty(state).map_err(|_| invalid())
}

impl Transition<'_> {
    fn prepare(&self, lock: &ProjectLock, bytes: &[u8]) -> Result<Journal> {
        let root = &lock.root;
        let path = root.join(LOCKFILE);
        let raw = read_regular(&path)?;
        if raw.as_ref().map(digest) != self.previous {
            return Err(Error::validation(
                "Project lockfile changed while planning. Retry the command.",
            ));
        }
        let backup = raw.map(|b| unique(&b)).transpose().map_err(|_| invalid())?;
        let mut planned = IndexMap::new();
        let mut backups = vec![];
        let mut has_external_files = false;
        for target in self.targets {
            target.verify(root, false)?;
            let mode = match target.mutation {
                Mutation::Check => continue,
                Mutation::Write(_) => None,
                Mutation::Delete { mode } => Some(mode),
            };
            let entry = journal_target(target.external, mode.is_some(), target.before.is_some());
            match entry {
                JournalTarget::Invalid => return Err(invalid()),
                JournalTarget::Manual => {
                    has_external_files = true;
                    continue;
                }
                JournalTarget::Backup => {
                    let after = target.after().map(hex::encode);
                    let before = target.before.ok_or_else(invalid)?;
                    let relative = target.resolved.strip_prefix(root).map_err(|_| invalid())?;
                    backups.push(Backup {
                        path: slashes(relative),
                        before: hex::encode(before),
                        after,
                        mode,
                    });
                }
                JournalTarget::Created => {
                    let after = target.after().map(hex::encode);
                    let file = target.resolved.to_str().ok_or_else(invalid)?.to_owned();
                    if planned.insert(file, after.ok_or_else(invalid)?).is_some() {
                        return Err(invalid());
                    }
                }
            }
        }
        Ok(Journal {
            id: Uuid::new_v4().to_string(),
            command: self.operation.name().into(),
            status: "pending".into(),
            current_step: "transaction".into(),
            last_completed_step: Step::Journal,
            planned_files: planned.keys().cloned().collect(),
            planned_hashes: planned,
            backups,
            has_external_files,
            install_dependencies: !self.packages.is_empty(),
            lockfile_was_absent: self.previous.is_none(),
            lockfile_backup: backup,
            lockfile_before_hash: self.previous.map(hex::encode),
            lockfile_after_hash: hash(bytes),
            lockfile_path: path,
        })
    }

    pub fn commit(&self, lock: &ProjectLock) -> Result<()> {
        let root = &lock.root;
        let bytes = encode(self.next, root)?;
        let published = Some(digest(&bytes));
        let mut entry = self.prepare(lock, &bytes)?;
        lock.idle()?;
        let mut revision = entry.publish(lock, None)?;
        entry.save(lock, revision)?;
        while let Some(step) = next(entry.last_completed_step, entry.install_dependencies) {
            match step {
                Step::Files => {
                    let guard = Batch::start(lock, revision, self.previous)?;
                    for target in self.targets {
                        target.apply(lock, &guard)?;
                    }
                    guard.full_check()?;
                }
                Step::Lockfile => {
                    atomic::publish_checked(
                        &entry.lockfile_path,
                        &bytes,
                        self.previous,
                        None,
                        || journal::guard(lock, revision, self.previous),
                        || {
                            for target in self.targets {
                                target.verify(root, true)?;
                            }
                            self.bases.verify(root)
                        },
                    )?;
                }
                Step::Packages => {
                    for command in self.packages {
                        journal::guard(lock, revision, published)?;
                        command.run(root)?;
                    }
                }
                Step::Journal => return Err(invalid()),
            }
            let expected = if step == Step::Files {
                self.previous
            } else {
                published
            };
            journal::guard(lock, revision, expected)?;
            entry.last_completed_step = step;
            revision = entry.publish(lock, Some(revision))?;
        }
        entry.clear(lock, revision, published)
    }
}

/// Tracking publishes metadata only. Its API has no package command or
/// file mutation parameter and it never opens a journal.
pub fn track(
    lock: &ProjectLock,
    previous: Option<Digest>,
    state: &State,
    checks: &[Target],
    bases: crate::bases::Required<'_>,
) -> Result<()> {
    let bytes = encode(state, &lock.root)?;
    atomic::publish_checked(
        &lock.root.join(LOCKFILE),
        &bytes,
        previous,
        None,
        || lock.idle(),
        || {
            for target in checks {
                if !matches!(target.mutation, Mutation::Check) {
                    return Err(Error::validation("Tracking cannot write source files."));
                }
                target.verify(&lock.root, false)?;
            }
            bases.verify(&lock.root)
        },
    )
}

#[cfg(test)]
mod tests;
