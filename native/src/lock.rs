//! Cooperate with both Rust and npm writers using the same marker format.
//! An abandoned marker is removable only after positive evidence of a dead
//! process on this host. Never recursively delete a project lock.
use crate::error::{Error, Result};
use crate::output;
use crate::paths::{JOURNAL, WRITER, metadata};
use same_file::Handle;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub struct ProjectLock {
    pub root: PathBuf,
    pub backup_dir: PathBuf,
    directory: PathBuf,
    marker: String,
    identity: Handle,
    project: Handle,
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
        let publish = || -> Result<Handle> {
            fs::File::create_new(candidate.join(&marker))?;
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
            Ok(identity)
        };
        let identity = publish().inspect_err(|_| {
            let _ = release(&candidate, &marker);
        })?;
        let lock = Self {
            root: root.into(),
            backup_dir: std::env::temp_dir(),
            directory,
            marker,
            identity,
            project,
        };
        lock.verify()?;
        Ok(lock)
    }

    fn owns_directory(&self) -> bool {
        fs::symlink_metadata(&self.directory).is_ok_and(|info| info.is_dir())
            && Handle::from_path(&self.directory).is_ok_and(|id| id == self.identity)
            && Handle::from_path(&self.root).is_ok_and(|id| id == self.project)
            && crate::paths::canonical(&self.root).is_ok_and(|root| root == self.root)
    }

    pub fn verify(&self) -> Result<()> {
        crate::runtime::check()?;
        if self.owns_directory()
            && fs::symlink_metadata(self.directory.join(&self.marker))
                .is_ok_and(|info| info.is_file())
        {
            Ok(())
        } else {
            Err(Error::file(
                "Cannot verify the project lock. Check for another writer before retrying.",
            ))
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

impl Drop for ProjectLock {
    fn drop(&mut self) {
        if self.owns_directory()
            && let Err(error) = release(&self.directory, &self.marker)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            output::error!("Cannot release Regpick project lock. {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
