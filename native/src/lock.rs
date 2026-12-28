//! Cooperate with both Rust and npm writers using the same marker format.
//! An abandoned marker is removable only after positive evidence of a dead
//! process on this host. Never recursively delete a project lock.
use crate::error::{Error, Result};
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
fn host() -> String {
    hex::encode(rustix::system::uname().nodename().to_bytes())
}

#[cfg(not(unix))]
fn host() -> String {
    hex::encode(std::env::var("COMPUTERNAME").unwrap_or_default())
}

#[cfg(unix)]
fn abandoned(marker: &str) -> bool {
    use rustix::process::{Pid, test_kill_process};
    let mut parts = marker.splitn(3, '-');
    if parts.next() != Some(&host()) {
        return false;
    }
    let Some(pid) = parts
        .next()
        .and_then(|s| s.parse().ok())
        .filter(|&p| p > 0)
        .and_then(Pid::from_raw)
    else {
        return false;
    };
    if !parts
        .next()
        .is_some_and(|id| id.len() == 36 && Uuid::parse_str(id).is_ok())
    {
        return false;
    }
    test_kill_process(pid) == Err(rustix::io::Errno::SRCH)
}

#[cfg(not(unix))]
fn abandoned(_: &str) -> bool {
    false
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
        let marker = format!("{}-{}-{}", host(), std::process::id(), Uuid::new_v4());
        let candidate = root.join(format!("{WRITER}-{marker}"));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&candidate)?;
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
                    [owner] if owner.to_str().is_some_and(abandoned) => {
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
            && self.root.canonicalize().is_ok_and(|root| root == self.root)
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
            eprintln!("Cannot release Regpick project lock. {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_live_owner_can_release_its_marker() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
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
