//! Paths catch replacement by rename. Kernel events catch edits to the
//! original inode, including writes through a different hard link.
use crate::paths::{JOURNAL, LOCKFILE};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::{fs, io};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "linux")]
use linux::Events;
#[cfg(target_os = "macos")]
use macos::Events;

#[derive(PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
    size: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

fn identify(path: &Path) -> io::Result<Option<Identity>> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return Err(io::Error::other("Not a regular state file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(Some(Identity::from(m)))
}

impl From<fs::Metadata> for Identity {
    fn from(m: fs::Metadata) -> Self {
        Self {
            device: m.dev(),
            inode: m.ino(),
            size: m.len(),
            mtime: (m.mtime(), m.mtime_nsec()),
            ctime: (m.ctime(), m.ctime_nsec()),
        }
    }
}

pub enum Observation {
    Unchanged,
    Recheck,
    Changed,
}

struct StateFile {
    path: PathBuf,
    expected: Option<Identity>,
}

impl StateFile {
    fn pin(path: PathBuf, exists: bool) -> io::Result<Self> {
        let expected = identify(&path)?;
        if expected.is_some() != exists {
            return Err(io::Error::other("State revision unavailable"));
        }
        Ok(Self { path, expected })
    }

    fn unchanged(&self) -> bool {
        identify(&self.path).is_ok_and(|observed| observed == self.expected)
    }
}

pub struct Watch {
    events: Events,
    journal: StateFile,
    lockfile: StateFile,
}

impl Watch {
    pub fn start(root: &Path, exists: bool) -> io::Result<Self> {
        let journal = StateFile::pin(root.join(JOURNAL), true)?;
        let lockfile = StateFile::pin(root.join(LOCKFILE), exists)?;
        let events = Events::start(&journal, &lockfile)?;
        Ok(Self {
            events,
            journal,
            lockfile,
        })
    }

    pub fn inspect(&self) -> Observation {
        if !self.journal.unchanged() || !self.lockfile.unchanged() {
            return Observation::Changed;
        }
        self.events.poll()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watches_the_original_inode_even_when_the_bytes_and_name_are_unchanged() {
        let project = tempfile::tempdir().unwrap();
        let root = crate::paths::canonical(project.path()).unwrap();
        fs::write(root.join(JOURNAL), "pending").unwrap();
        fs::write(root.join(LOCKFILE), "before").unwrap();
        for (path, data) in [(JOURNAL, "pending"), (LOCKFILE, "before")] {
            let alias = root.join(format!("{path}.alias"));
            fs::hard_link(root.join(path), &alias).unwrap();
            let watch = Watch::start(&root, true).unwrap();
            assert!(matches!(watch.events.poll(), Observation::Unchanged));
            fs::write(root.join("unrelated"), "other").unwrap();
            fs::read(root.join(path)).unwrap();
            assert!(matches!(watch.events.poll(), Observation::Unchanged));
            fs::write(alias, data).unwrap();
            // Check the actual kernel event independently of metadata.
            assert!(matches!(watch.events.poll(), Observation::Changed));
        }
    }

    #[test]
    fn creation_of_a_previously_absent_lockfile_invalidates_the_batch() {
        let project = tempfile::tempdir().unwrap();
        let root = crate::paths::canonical(project.path()).unwrap();
        fs::write(root.join(JOURNAL), "pending").unwrap();
        let watch = Watch::start(&root, false).unwrap();
        assert!(matches!(watch.inspect(), Observation::Unchanged));
        fs::write(root.join(LOCKFILE), "outside save").unwrap();
        assert!(matches!(watch.inspect(), Observation::Changed));
    }
}
