//! Cooperate with both Rust and npm writers using the same marker format.
//! An abandoned marker is removable only after positive evidence of a dead
//! process on this host. Never recursively delete a project lock.
use crate::error::{Error, Result};
use crate::interaction::{Interaction, Notice};
use crate::paths::{JOURNAL, WRITER, metadata};
use same_file::Handle;
use std::path::{Path, PathBuf};
use std::{fs, io};
use uuid::Uuid;

pub struct ProjectLock {
    pub root: PathBuf,
    pub backup_dir: PathBuf,
    directory: PathBuf,
    marker: String,
    identity: Handle,
    owner: Option<MarkerId>,
    project: Handle,
    pub(crate) interface: Option<std::sync::Arc<dyn Interaction>>,
}

// Windows cannot reliably rename a directory containing an open file.
// Retain the same volume and file index that same_file compares, closing
// the child handle before publishing the directory. Unix can pin the inode.
#[cfg(unix)]
type MarkerId = Handle;

#[cfg(windows)]
#[derive(PartialEq, Eq)]
struct MarkerId(u64, u64);

#[cfg(windows)]
impl MarkerId {
    fn from_file(file: fs::File) -> io::Result<Self> {
        let handle = winapi_util::Handle::from_file(file);
        let info = winapi_util::file::information(&handle)?;
        Ok(Self(info.volume_serial_number(), info.file_index()))
    }

    fn from_path(path: PathBuf) -> io::Result<Self> {
        Self::from_file(fs::File::open(path)?)
    }
}

#[cfg(unix)]
fn host() -> Result<String> {
    Ok(hex::encode(rustix::system::uname().nodename().to_bytes()))
}

#[cfg(windows)]
fn host() -> Result<String> {
    winsafe::GetComputerName()
        .map(hex::encode)
        .map_err(|_| Error::file("Could not identify the project lock host."))
}

#[cfg(unix)]
fn exited(pid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process};
    i32::try_from(pid)
        .ok()
        .and_then(Pid::from_raw)
        .is_some_and(|id| test_kill_process(id) == Err(rustix::io::Errno::SRCH))
}

#[cfg(windows)]
fn exited(pid: u32) -> bool {
    use winsafe::{HPROCESS, co};
    // Access denied or any ambiguous failure keeps the marker intact.
    matches!(
        HPROCESS::OpenProcess(co::PROCESS::QUERY_LIMITED_INFORMATION, false, pid),
        Err(co::ERROR::INVALID_PARAMETER)
    )
}

fn abandoned(marker: &str, host: &str) -> bool {
    let mut parts = marker.splitn(3, '-');
    if host.is_empty() || parts.next() != Some(host) {
        return false;
    }
    let Some(pid) = parts.next().and_then(|s| s.parse().ok()).filter(|&p| p > 0) else {
        return false;
    };
    parts
        .next()
        .is_some_and(|id| id.len() == 36 && Uuid::parse_str(id).is_ok())
        && exited(pid)
}

fn release(dir: &Path, marker: &str) -> std::io::Result<()> {
    #[cfg(feature = "test-support")]
    crate::testing::fail_if(dir, crate::testing::Fault::DenyUnlock)?;
    fs::remove_file(dir.join(marker))?;
    fs::remove_dir(dir)
}

impl ProjectLock {
    pub fn acquire(root: &Path) -> Result<Self> {
        Self::publish(root).map_err(|e| {
            Error::file(format!(
                "Cannot lock project {}: {}",
                root.display(),
                e.message
            ))
        })
    }

    fn publish(root: &Path) -> Result<Self> {
        let project = Handle::from_path(root)?;
        let directory = root.join(WRITER);
        let host = host()?;
        let marker = format!("{host}-{}-{}", std::process::id(), Uuid::new_v4());
        let candidate = root.join(format!("{WRITER}-{marker}"));
        crate::atomic::create_dir(&candidate, true)?;
        let publish = || -> Result<(Handle, MarkerId)> {
            let owner = MarkerId::from_file(fs::File::create_new(candidate.join(&marker))?)?;
            let identity = Handle::from_path(&candidate)?;
            if let Err(error) = fs::rename(&candidate, &directory) {
                if !fs::symlink_metadata(&directory)?.is_dir() {
                    return Err(error.into());
                }
                let owners = fs::read_dir(&directory)?
                    .map(|e| e.map(|e| e.file_name()))
                    .collect::<std::io::Result<Vec<_>>>()?;
                match owners.as_slice() {
                    [owner] if owner.to_str().is_some_and(|name| abandoned(name, &host)) => {
                        release(&directory, owner.to_str().expect("checked"))?;
                    }
                    [] => {
                        fs::remove_dir(&directory)?;
                    }
                    _ => {
                        return Err(Error::file(
                            "Another regpick operation is active. Retry when it finishes.",
                        ));
                    }
                }
                fs::rename(&candidate, &directory)?;
            }
            Ok((identity, owner))
        };
        let (identity, owner) = publish().inspect_err(|_| {
            let _ = release(&candidate, &marker);
        })?;
        let lock = Self {
            root: root.into(),
            backup_dir: std::env::temp_dir(),
            interface: None,
            directory,
            marker,
            identity,
            owner: Some(owner),
            project,
        };
        lock.verify()?;
        Ok(lock)
    }

    fn owns_directory(&self) -> io::Result<bool> {
        Ok(fs::symlink_metadata(&self.directory)?.is_dir()
            && Handle::from_path(&self.directory)? == self.identity
            && Handle::from_path(&self.root)? == self.project
            && crate::paths::canonical(&self.root)? == self.root)
    }

    fn owns_marker(&self, owner: &MarkerId) -> io::Result<bool> {
        let marker = self.directory.join(&self.marker);
        Ok(fs::symlink_metadata(&marker)?.is_file() && MarkerId::from_path(marker)? == *owner)
    }

    pub fn verify(&self) -> Result<()> {
        crate::runtime::check()?;
        if self.owns_directory().unwrap_or(false)
            && self
                .owner
                .as_ref()
                .is_some_and(|owner| self.owns_marker(owner).unwrap_or(false))
        {
            Ok(())
        } else {
            Err(Error::file(
                "Cannot verify the project lock. Check for another writer before retrying.",
            ))
        }
    }

    // Taking the identity disarms Drop. A failed release must not retry
    // against a path that may already belong to the next writer.
    fn unlock(&mut self) -> io::Result<()> {
        let Some(owner) = self.owner.take() else {
            return Ok(());
        };
        let attempt = || {
            if !self.owns_directory()? {
                return Ok(());
            }
            if !self.owns_marker(&owner)? {
                return Err(io::Error::other("Lock marker replaced"));
            }
            #[cfg(unix)]
            drop(owner);
            release(&self.directory, &self.marker)
        };
        match attempt() {
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::DirectoryNotEmpty
                ) =>
            {
                Ok(())
            }
            result => result,
        }
    }

    pub fn finish<T>(mut self, result: Result<T>) -> Result<T> {
        if self.unlock().is_ok() {
            return result;
        }
        match result {
            Ok(_) => Err(Error::file(UNLOCK_FAILED)),
            Err(error) => Err(error.with_unlock_warning(UNLOCK_FAILED)),
        }
    }

    pub fn idle(&self) -> Result<()> {
        self.verify()?;
        if metadata(&self.root.join(JOURNAL))?.is_some() {
            return Err(Error::validation(
                "Resolve the pending operation before changing the project.",
            ));
        }
        Ok(())
    }
}

const UNLOCK_FAILED: &str = "Cannot unlock project. Check for other writers and preserve any journal and backups before retrying.";

impl Drop for ProjectLock {
    fn drop(&mut self) {
        if self.unlock().is_err()
            && let Some(ui) = &self.interface
        {
            ui.notify(Notice::UnlockFailure(UNLOCK_FAILED));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replaced_marker_invalidates_the_lock_and_an_otherwise_successful_result() {
        let project = tempfile::tempdir().unwrap();
        let root = crate::paths::canonical(project.path()).unwrap();
        let lock = ProjectLock::acquire(&root).unwrap();
        let file = lock.directory.join(&lock.marker);
        fs::rename(&file, root.join("original")).unwrap();
        fs::write(&file, "other").unwrap();
        assert!(lock.verify().is_err());
        let error = lock.finish(Ok(())).unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::FileSystemError);
        assert_eq!(error.message, UNLOCK_FAILED);
        assert_eq!(fs::read_to_string(file).unwrap(), "other");
    }

    #[test]
    fn only_a_live_owner_can_release_its_marker() {
        let project = tempfile::tempdir().unwrap();
        let root = crate::paths::canonical(project.path()).unwrap();
        let first = ProjectLock::acquire(&root).unwrap();
        assert!(ProjectLock::acquire(&root).is_err());
        fs::rename(&first.directory, root.join("old")).unwrap();
        let second = ProjectLock::acquire(&root).unwrap();
        assert!(first.verify().is_err());
        drop(first);
        second.idle().unwrap();
        fs::write(root.join(JOURNAL), "pending").unwrap();
        assert!(second.idle().is_err());
        drop(second);
        assert!(!root.join(WRITER).exists());
    }
}
