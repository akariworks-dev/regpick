//! The npm CLI's v5 journal and backup layout. Journal paths never select
//! the project root, and backup names are derived from digests only.
use crate::atomic;
use crate::error::{Error, ErrorCode, Result};
use crate::hash::{self, digest, hash};
use crate::json::unique;
use crate::lock::ProjectLock;
use crate::paths::{JOURNAL, LOCKFILE, copy_hash, locate};
use crate::state::State;
use indexmap::IndexMap;
use path_clean::PathClean;
use regpick_policy::{Digest, Step};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Deserialize, Serialize)]
#[serde(remote = "Step")]
enum Marker {
    #[serde(rename = "write_journal")]
    Journal,
    #[serde(rename = "commit_files")]
    Files,
    #[serde(rename = "commit_lockfile")]
    Lockfile,
    #[serde(rename = "reconcile_deps")]
    Packages,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Backup {
    pub path: String,
    pub before: String,
    pub after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
}

impl Backup {
    fn location(&self, lock: &ProjectLock, id: &str) -> PathBuf {
        let root = &lock.root;
        let key = hash(json!([root, id, self.path, self.before, self.after]).to_string());
        lock.backup_dir.join(format!("regpick-{key}.bak"))
    }

    pub fn copy(&self, lock: &ProjectLock, id: &str, out: &mut impl Write) -> Result<Digest> {
        let saved = copy_hash(&self.location(lock, id), out)?
            .ok_or_else(|| Error::file(format!("Missing backup: {}", self.path)))?;
        if Some(saved) != hash::parse(&self.before) {
            return Err(Error::file(format!(
                "Backup checksum mismatch: {}",
                self.path
            )));
        }
        Ok(saved)
    }

    fn save(&self, lock: &ProjectLock, id: &str) -> Result<()> {
        let path = if self.path == LOCKFILE {
            lock.root.join(LOCKFILE)
        } else {
            physical(&lock.root, &self.path)?
        };
        if let Some(bits) = self.mode
            && atomic::mode(&fs::symlink_metadata(&path)?) != bits
        {
            return Err(Error::file(format!(
                "Permissions changed while removing: {}",
                self.path
            )));
        }
        lock.verify()?;
        let mut backup = atomic::Staged::new(
            tempfile::Builder::new()
                .prefix("regpick-")
                .tempfile_in(&lock.backup_dir)?,
        );
        let expected = hash::parse(&self.before).ok_or_else(invalid)?;
        if copy_hash(&path, backup.file())? != Some(expected) {
            return Err(Error::file(format!(
                "Target changed while planning: {}",
                self.path
            )));
        }
        backup.publish(
            &self.location(lock, id),
            atomic::Publication::Create,
            expected,
            || Ok(()),
            || lock.verify(),
        )
    }
}

pub fn physical(root: &Path, file: &str) -> Result<PathBuf> {
    let invalid = || Error::file(format!("Invalid recovery target: {file}"));
    // A path read from a journal is a recovery failure, not a bad CLI
    // argument. Preserve genuine filesystem errors for the operator.
    let location = locate(root, file).map_err(|e| {
        if e.code == ErrorCode::ValidationError {
            invalid()
        } else {
            e
        }
    })?;
    if location.blocked_by.is_some() || location.resolved != root.join(file).clean() {
        return Err(invalid());
    }
    Ok(location.resolved)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Journal {
    pub id: String,
    pub command: String,
    pub status: String,
    pub current_step: String,
    #[serde(with = "Marker")]
    pub last_completed_step: Step,
    pub planned_files: Vec<String>,
    pub planned_hashes: IndexMap<String, String>,
    pub backups: Vec<Backup>,
    pub has_external_files: bool,
    pub install_dependencies: bool,
    pub lockfile_was_absent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lockfile_backup: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lockfile_before_hash: Option<String>,
    pub lockfile_after_hash: String,
    pub lockfile_path: PathBuf,
}

pub fn invalid() -> Error {
    Error::file(format!(
        "Cannot read {JOURNAL}. Preserve the journal and backups. Check permissions and recover with the Regpick version that started the operation."
    ))
}

impl Journal {
    pub fn decode(root: &Path, bytes: &[u8]) -> Result<Self> {
        let raw = unique(bytes).map_err(|_| invalid())?;
        if raw
            .get("currentStep")
            .is_some_and(|step| step != "transaction")
        {
            return Err(Error::file(format!(
                "Cannot read {JOURNAL}. Unsupported recovery journal. Preserve the journal and backups and recover with the Regpick version that started the operation."
            )));
        }
        let entry = Self::deserialize(&raw).map_err(|_| invalid())?;
        if entry.lockfile_path != root.join(LOCKFILE) {
            let path = &entry.lockfile_path;
            if !path.is_absolute()
                || path.file_name().is_none_or(|f| f != LOCKFILE)
                || !path
                    .parent()
                    .and_then(|p| crate::paths::canonical(p).ok())
                    .is_some_and(|p| p == root)
            {
                return Err(Error::file(
                    "Recovery journal belongs to a different project or its original directory is unavailable. Preserve the journal and backups for review.",
                ));
            }
        }
        if entry.id.is_empty()
            || entry.status != "pending"
            || entry.current_step != "transaction"
            || !matches!(entry.command.as_str(), "add" | "update" | "remove")
            || (entry.last_completed_step == Step::Packages && !entry.install_dependencies)
            || hash::parse(&entry.lockfile_after_hash).is_none()
            || entry.planned_files.len() != entry.planned_hashes.len()
            || entry
                .planned_hashes
                .values()
                .any(|d| hash::parse(d).is_none())
        {
            return Err(invalid());
        }
        let previous = if entry.lockfile_was_absent {
            if entry.command != "add"
                || raw.get("lockfileBackup").is_some()
                || raw.get("lockfileBeforeHash").is_some()
            {
                return Err(invalid());
            }
            State::default()
        } else {
            let backup = State::deserialize(entry.lockfile_backup.as_ref().ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            if !backup.valid() || entry.before().is_none() {
                return Err(invalid());
            }
            backup
        };
        let mut names = HashSet::new();
        for path in &entry.planned_files {
            if path.is_empty()
                || !entry.planned_hashes.contains_key(path)
                || !names.insert(root.join(path).clean())
            {
                return Err(invalid());
            }
        }
        for (i, b) in entry.backups.iter().enumerate() {
            if b.path.is_empty()
                || !names.insert(root.join(&b.path).clean())
                || hash::parse(&b.before).is_none()
                || b.after.as_deref().is_some_and(|h| hash::parse(h).is_none())
                || raw["backups"][i].get("after").is_none()
                || b.mode.is_some_and(|m| m > 0o777)
                || (b.after.is_none() && (b.mode.is_none() || entry.command != "remove"))
            {
                return Err(invalid());
            }
        }
        if entry.command == "remove" {
            entry.validate_removal(root, &previous)?;
        }
        Ok(entry)
    }

    fn validate_removal(&self, root: &Path, state: &State) -> Result<()> {
        if self.install_dependencies || !self.planned_files.is_empty() || self.has_external_files {
            return Err(invalid());
        }
        let mut owned = std::collections::HashMap::new();
        let mut documents = HashSet::new();
        for record in state.components.values() {
            let skipped: HashSet<_> = record
                .skipped()
                .iter()
                .map(|p| root.join(p).clean())
                .collect();
            for f in &record.files {
                let path = root.join(&f.path).clean();
                let hash = if skipped.contains(&path) {
                    None
                } else {
                    f.hash.as_deref()
                };
                owned.entry(path).and_modify(|v| *v = None).or_insert(hash);
            }
            documents.extend(
                record
                    .properties()
                    .iter()
                    .filter(|p| p.managed)
                    .map(|p| p.claim.path.as_str()),
            );
            documents.extend(
                record
                    .variables()
                    .iter()
                    .filter(|p| p.managed)
                    .map(|p| p.claim.path.as_str()),
            );
        }
        for file in &self.backups {
            if file.after.is_none() {
                if owned.get(&root.join(&file.path).clean()) != Some(&Some(file.before.as_str())) {
                    return Err(invalid());
                }
            } else if !documents.contains(file.path.replace('\\', "/").as_str()) {
                return Err(invalid());
            }
        }
        Ok(())
    }

    pub fn before(&self) -> Option<Digest> {
        self.lockfile_before_hash.as_deref().and_then(hash::parse)
    }

    pub fn lock_backup(&self) -> Option<Backup> {
        Some(Backup {
            path: LOCKFILE.into(),
            before: self.lockfile_before_hash.clone()?,
            after: Some(self.lockfile_after_hash.clone()),
            mode: None,
        })
    }

    pub fn publish(&self, lock: &ProjectLock, expected: Option<Digest>) -> Result<Digest> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|_| invalid())?;
        Self::decode(&lock.root, &bytes)?;
        atomic::publish(
            &lock.root.join(JOURNAL),
            &bytes,
            expected,
            Some(0o600),
            || lock.verify(),
        )?;
        Ok(digest(&bytes))
    }

    pub fn save(&self, lock: &ProjectLock, revision: Digest) -> Result<()> {
        for file in self.lock_backup().iter().chain(&self.backups) {
            file.save(lock, &self.id)?;
        }
        // One directory sync covers the entire group. Do it before the
        // first destructive operation can depend on a backup name.
        if !self.lockfile_was_absent || !self.backups.is_empty() {
            atomic::sync_directory(&lock.backup_dir)?;
        }
        guard(lock, revision, self.before())
    }

    pub fn clear(
        &self,
        lock: &ProjectLock,
        revision: Digest,
        expected: Option<Digest>,
    ) -> Result<()> {
        guard(lock, revision, expected)?;
        for file in self.lock_backup().iter().chain(&self.backups) {
            let path = file.location(lock, &self.id);
            if let Err(e) = fs::remove_file(path)
                && e.kind() != std::io::ErrorKind::NotFound
            {
                return Err(e.into());
            }
        }
        discard_link(&lock.root.join(JOURNAL), &self.id)?;
        atomic::remove(&lock.root.join(JOURNAL), revision, None, || {
            guard(lock, revision, expected)
        })
    }
}

pub fn guard(lock: &ProjectLock, revision: Digest, expected: Option<Digest>) -> Result<()> {
    lock.verify()?;
    atomic::require_hash(
        &lock.root.join(JOURNAL),
        Some(revision),
        "Journal changed during the operation. Preserve the journal and backups for review.",
    )?;
    atomic::require_hash(
        &lock.root.join(LOCKFILE),
        expected,
        "Project lockfile changed while writing. Review the change before retrying.",
    )?;
    lock.verify()
}

/// The npm writer can crash after link(2), before unlinking the staged
/// name. Never infer ownership from a name alone, even for a known journal.
pub fn discard_link(target: &Path, id: &str) -> Result<()> {
    let name = target
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(invalid)?;
    let key = hash(json!([id, name]).to_string());
    let alias = target.with_file_name(format!(".regpick-{key}.tmp"));
    if crate::paths::metadata(&alias)?.is_some_and(|m| m.is_file())
        && crate::paths::metadata(target)?.is_some_and(|m| m.is_file())
        && same_file::is_same_file(target, &alias)?
    {
        fs::remove_file(alias)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::canonical;

    #[test]
    fn streamed_backups_never_publish_an_unverified_prefix() {
        let project = tempfile::tempdir().unwrap();
        let storage = tempfile::tempdir().unwrap();
        let root = canonical(project.path()).unwrap();
        let mut lock = ProjectLock::acquire(&root).unwrap();
        lock.backup_dir = canonical(storage.path()).unwrap();
        let mut original = vec![0xff; 3 * 32 * 1024];
        original.push(0);
        let mut damaged = original.clone();
        *damaged.last_mut().unwrap() = 1;
        let new = b"published";
        let target = root.join("asset.bin");
        let backup = Backup {
            path: "asset.bin".into(),
            before: hash(&original),
            after: Some(hash(new)),
            mode: None,
        };
        let id = "stream";
        let slot = backup.location(&lock, id);
        // A change since planning must never be published under a known digest.
        fs::write(&target, &damaged).unwrap();
        assert!(backup.save(&lock, id).is_err());
        assert_eq!(fs::read_dir(storage.path()).unwrap().count(), 0);
        fs::write(&target, &original).unwrap();
        backup.save(&lock, id).unwrap();
        assert!(backup.save(&lock, id).is_err(), "exclusive backup creation");
        assert_eq!(fs::read_dir(storage.path()).unwrap().count(), 1);
        #[cfg(unix)]
        assert_eq!(atomic::mode(&fs::metadata(&slot).unwrap()) & 0o077, 0);

        fs::write(&target, new).unwrap();
        backup.copy(&lock, id, &mut std::io::sink()).unwrap();
        // Corrupt only the final byte between preflight and the real restore.
        fs::write(&slot, &damaged).unwrap();
        let restore = || {
            atomic::publish_from(
                &target,
                |staged| backup.copy(&lock, id, staged),
                Some(digest(new)),
                None,
                || lock.verify(),
                || Ok(()),
            )
        };
        let error = restore().unwrap_err();
        assert!(error.message.contains("checksum mismatch"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), new);
        assert_eq!(fs::read(&slot).unwrap(), damaged);
        assert_eq!(
            fs::read_dir(&root).unwrap().count(),
            2,
            "file and writer lock"
        );
        fs::write(&slot, &original).unwrap();
        restore().unwrap();
        assert_eq!(fs::read(&target).unwrap(), original);
    }
}
