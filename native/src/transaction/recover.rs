use super::guard::Batch;
use super::journal::{self, Backup, Journal, invalid, physical};
use crate::atomic;
use crate::error::{Error, Result};
use crate::hash::{self, digest};
use crate::json::unique;
use crate::lock::ProjectLock;
use crate::output;
use crate::paths::{JOURNAL, LOCKFILE, file_hash, read_regular};
use regpick_policy::{Digest, Recovery, Restore, recover, restore};
use std::path::Path;

pub fn begin_command(args: &crate::cli::Args, reviewed: bool) -> Result<ProjectLock> {
    if !args.isolated {
        return begin(&args.root, reviewed);
    }
    // The demo has no prior operations to recover. Keep every temporary
    // file inside its private directory, even if TMPDIR is a user project.
    let mut lock = begin(&args.root, true)?;
    lock.backup_dir = args.root.parent().ok_or_else(invalid)?.to_owned();
    Ok(lock)
}

pub fn begin(root: &Path, reviewed: bool) -> Result<ProjectLock> {
    let lock = ProjectLock::acquire(root)?;
    if !reviewed {
        recover_pending(&lock)?;
    }
    lock.idle()?;
    Ok(lock)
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
        Recovery::RollbackFiles => "rollback_files",
        Recovery::RollbackFull => "rollback_full",
        Recovery::WarnPackages => "warn_deps_incomplete",
        Recovery::Cleanup => "cleanup_journal",
    };
    output::line!("Previous incomplete operation detected. Recovering ({name})...");
    let expected = match action {
        Recovery::RollbackFiles | Recovery::RollbackFull => {
            if entry.has_external_files {
                output::error!(
                    "Review files outside the project manually. Recovery leaves them in place."
                );
            }
            rollback(lock, &entry, revision, current)?;
            before
        }
        Recovery::WarnPackages => {
            output::error!(
                "Component files and lockfile were saved. Dependency installation may be incomplete. Check your package manager before retrying."
            );
            Some(after)
        }
        Recovery::Cleanup => Some(after),
        Recovery::Stop => unreachable!(),
    };
    entry.clear(lock, revision, expected)?;
    output::error!("Recovery completed.");
    Ok(())
}

fn rollback(
    lock: &ProjectLock,
    entry: &Journal,
    revision: Digest,
    current: Option<Digest>,
) -> Result<()> {
    let root = &lock.root;
    // Verify every backup and destination first. Only keep one file's bytes
    // resident and repeat the validation before restoring each target.
    if current != entry.before()
        && let Some(file) = entry.lock_backup()
    {
        checked_lock_backup(lock, entry, &file)?;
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
                    let bytes = file.bytes(lock, &entry.id)?;
                    if apply {
                        atomic::publish(&path, &bytes, after, file.mode, || {
                            guard.verify()?;
                            physical(root, &file.path).map(|_| ())
                        })?;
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
    if current != entry.before() {
        let path = root.join(LOCKFILE);
        let verify = || journal::guard(lock, revision, current);
        if let Some(file) = entry.lock_backup() {
            let bytes = checked_lock_backup(lock, entry, &file)?;
            atomic::publish(&path, &bytes, current, None, verify)?;
        } else {
            verify()?;
            journal::discard_link(&path, &entry.id)?;
            atomic::remove(&path, current.ok_or_else(invalid)?, None, verify)?;
        }
    }
    Ok(())
}

fn checked_lock_backup(lock: &ProjectLock, entry: &Journal, file: &Backup) -> Result<Vec<u8>> {
    let bytes = file.bytes(lock, &entry.id)?;
    let parsed = unique(&bytes).map_err(|_| invalid())?;
    if Some(&parsed) != entry.lockfile_backup.as_ref() {
        return Err(Error::file("Lockfile backup differs from the journal."));
    }
    Ok(bytes)
}

fn changed(path: &str) -> Error {
    Error::file(format!(
        "Recovery failed: File has changed since installation: {path}. Check the journal before retrying."
    ))
}
