use super::guard::Batch;
use super::journal::{self, Journal, invalid, physical};
use crate::atomic;
use crate::error::{Error, ErrorCode, Result};
use crate::hash::{self, digest};
use crate::interaction::{Interaction, Notice};
use crate::json::unique;
use crate::lock::ProjectLock;
use crate::paths::{JOURNAL, LOCKFILE, file_hash, read_regular};
use regpick_policy::{Digest, LockUndo, Recovery, Restore, Step, recover, restore};
use std::path::Path;
use std::sync::Arc;

/// Commands bound to an existing approval must not change its inputs by
/// implicitly recovering an older operation.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Pending {
    Recover,
    Reject,
}

impl Pending {
    fn acquire(self, root: &Path, interface: Option<Arc<dyn Interaction>>) -> Result<ProjectLock> {
        let mut lock = ProjectLock::acquire(root)?;
        lock.interface = interface;
        let ready = match self {
            Self::Recover => recover_pending(&lock),
            Self::Reject => Ok(()),
        }
        .and_then(|()| lock.idle());
        match ready {
            Ok(()) => Ok(lock),
            Err(error) => lock.finish(Err(error)),
        }
    }

    pub fn write<T>(
        self,
        args: &crate::invocation::Invocation,
        run: impl FnOnce(&ProjectLock) -> Result<T>,
    ) -> Result<T> {
        // Before even acquiring the lock: recovery itself can mutate files.
        args.require_write()?;
        let lock = if args.isolated {
            // Keep all demo state in the temporary directory even
            // when TMPDIR points to a real project.
            let parent = args.root.parent().ok_or_else(invalid)?;
            let mut isolated = Self::Reject.acquire(&args.root, args.interface.clone())?;
            isolated.backup_dir = parent.to_owned();
            isolated
        } else {
            self.acquire(&args.root, args.interface.clone())?
        };
        let result = run(&lock);
        lock.finish(result)
    }

    pub fn preview_or_write<T>(
        self,
        args: &crate::invocation::Invocation,
        preview: bool,
        run: impl FnOnce(Option<&ProjectLock>) -> Result<T>,
    ) -> Result<T> {
        if preview {
            run(None)
        } else {
            self.write(args, |lock| run(Some(lock)))
        }
    }
}

#[cfg(any(test, feature = "test-support"))]
pub fn begin(root: &Path, reviewed: bool) -> Result<ProjectLock> {
    let policy = if reviewed {
        Pending::Reject
    } else {
        Pending::Recover
    };
    policy.acquire(root, None)
}

fn recover_pending(lock: &ProjectLock) -> Result<()> {
    let root = &lock.root;
    let Some(bytes) = read_regular(&root.join(JOURNAL))? else {
        return Ok(());
    };
    let entry = Journal::decode(root, &bytes)?;
    let revision = digest(bytes);
    let current = file_hash(&root.join(LOCKFILE))?;
    let before = entry.before();
    let after = hash::parse(&entry.lockfile_after_hash).ok_or_else(invalid)?;
    let action = recover(
        entry.last_completed_step,
        entry.install_dependencies,
        before,
        after,
        current,
    );
    let name = match action {
        Recovery::Stop => {
            return Err(Error::file(
                "Recovery stopped because the lockfile changed. Back it up and review the journal before retrying.",
            ));
        }
        Recovery::Rollback(_) if entry.last_completed_step == Step::Journal => "rollback_files",
        Recovery::Rollback(_) => "rollback_full",
        Recovery::WarnPackages => "warn_deps_incomplete",
        Recovery::Cleanup => "cleanup_journal",
    };
    let notify = |event| {
        if let Some(ui) = &lock.interface {
            ui.notify(event)
        }
    };
    notify(Notice::Recovering(name));
    let expected = match action {
        Recovery::Rollback(undo) => {
            if entry.has_external_files {
                notify(Notice::ExternalFiles);
            }
            rollback(lock, &entry, revision, current, undo).map_err(recovery_failure)?;
            before
        }
        Recovery::WarnPackages => {
            notify(Notice::IncompletePackages);
            Some(after)
        }
        Recovery::Cleanup => Some(after),
        Recovery::Stop => unreachable!(),
    };
    entry
        .clear(lock, revision, expected)
        .map_err(recovery_failure)?;
    notify(Notice::Recovered);
    Ok(())
}

fn rollback(
    lock: &ProjectLock,
    entry: &Journal,
    revision: Digest,
    current: Option<Digest>,
    undo: LockUndo,
) -> Result<()> {
    let root = &lock.root;
    // Verify every backup and destination first. Only keep one file's bytes
    // resident and repeat the validation before restoring each target.
    if undo == LockUndo::Replace {
        checked_lock_backup(lock, entry)?;
    }
    let guard = Batch::start(lock, revision, current)?;
    for apply in [false, true] {
        for file in &entry.backups {
            let path = physical(root, &file.path)?;
            let before = hash::parse(&file.before).ok_or_else(invalid)?;
            let after = file.after.as_deref().and_then(hash::parse);
            match restore(Some(before), after, file_hash(&path)?) {
                Restore::AlreadyRestored => {
                    if apply && file.after.is_none() {
                        guard.verify()?;
                        journal::discard_link(&path, &entry.id)?;
                    }
                    continue;
                }
                Restore::RestoreBytes => {
                    if apply {
                        atomic::publish_from(
                            &path,
                            |staged| file.copy(lock, &entry.id, staged),
                            after,
                            file.mode,
                            || {
                                guard.verify()?;
                                physical(root, &file.path).map(|_| ())
                            },
                            || Ok(()),
                        )?;
                    } else {
                        file.copy(lock, &entry.id, &mut std::io::sink())?;
                    }
                }
                _ => return Err(changed(&file.path)),
            }
        }
        for file in &entry.planned_files {
            let path = physical(root, file)?;
            let after = hash::parse(&entry.planned_hashes[file]).ok_or_else(invalid)?;
            match restore(None, Some(after), file_hash(&path)?) {
                Restore::AlreadyRestored => continue,
                Restore::RemoveCreated => {
                    if apply {
                        guard.verify()?;
                        journal::discard_link(&path, &entry.id)?;
                        atomic::remove(&path, after, None, || {
                            guard.verify()?;
                            physical(root, file).map(|_| ())
                        })?;
                    }
                }
                _ => return Err(changed(file)),
            }
        }
        guard.full_check()?;
    }

    // Only the fixed lockfile name can bypass state-path protection.
    let path = root.join(LOCKFILE);
    let verify = || journal::guard(lock, revision, current);
    match undo {
        LockUndo::Keep => Ok(()),
        LockUndo::Replace => {
            let bytes = checked_lock_backup(lock, entry)?;
            atomic::publish(&path, &bytes, current, None, verify)
        }
        LockUndo::Remove => {
            verify()?;
            journal::discard_link(&path, &entry.id)?;
            atomic::remove(&path, current.ok_or_else(invalid)?, None, verify)
        }
    }
}

fn checked_lock_backup(lock: &ProjectLock, entry: &Journal) -> Result<Vec<u8>> {
    let file = entry.lock_backup().ok_or_else(invalid)?;
    let failed = |message: &str| Error::file(format!("Cannot verify lockfile backup: {message}"));
    let mut bytes = vec![];
    file.copy(lock, &entry.id, &mut bytes)
        .map_err(|e| failed(&e.message))?;
    let parsed = unique(&bytes).map_err(|_| failed("Invalid lockfile"))?;
    if Some(&parsed) != entry.lockfile_backup.as_ref() {
        return Err(failed("Lockfile backup differs from the journal"));
    }
    Ok(bytes)
}

fn changed(path: &str) -> Error {
    Error::file(format!("File has changed since installation: {path}"))
}

fn recovery_failure(cause: Error) -> Error {
    if cause.code == ErrorCode::UserCancelled {
        return cause;
    }
    Error::file(format!(
        "Recovery failed: {}. Check the journal before retrying.",
        cause.message.trim_end_matches('.')
    ))
}
