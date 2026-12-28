//! Pin the two state revisions across a file batch. Hash at both boundaries.
//! Between them check identity and kernel change notifications on Linux.
//! Missing watch support uses full hashes before every mutation.
use super::journal;
use crate::error::Result;
use crate::lock::ProjectLock;
use regpick_policy::Digest;

pub struct Batch<'a> {
    lock: &'a ProjectLock,
    revision: Digest,
    expected: Option<Digest>,
    #[cfg(target_os = "linux")]
    watch: Option<linux::Watch>,
}

impl<'a> Batch<'a> {
    pub fn start(
        lock: &'a ProjectLock,
        revision: Digest,
        expected: Option<Digest>,
    ) -> Result<Self> {
        #[cfg(target_os = "linux")]
        let watch = linux::Watch::start(&lock.root, expected.is_some()).ok();
        journal::guard(lock, revision, expected)?;
        Ok(Self {
            lock,
            revision,
            expected,
            #[cfg(target_os = "linux")]
            watch,
        })
    }

    pub fn verify(&self) -> Result<()> {
        #[cfg(target_os = "linux")]
        if let Some(watch) = &self.watch {
            self.lock.verify()?;
            return match watch.inspect(&self.lock.root) {
                linux::Observation::Unchanged => Ok(()),
                linux::Observation::Closed => self.full_check(),
                linux::Observation::Changed => {
                    // Invalidate on overflow, watch loss, a rewrite with
                    // identical bytes or a change through a hard link.
                    self.full_check()?;
                    Err(crate::error::Error::file(
                        "State files changed during the operation. Preserve the journal and backups for review.",
                    ))
                }
            };
        }
        self.full_check()
    }

    pub fn full_check(&self) -> Result<()> {
        journal::guard(self.lock, self.revision, self.expected)
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use crate::paths::{JOURNAL, LOCKFILE};
    use rustix::fs::inotify::{self, CreateFlags, WatchFlags};
    use std::mem::MaybeUninit;
    use std::os::fd::OwnedFd;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;
    use std::{fs, io};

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
        Ok(Some(Identity {
            device: m.dev(),
            inode: m.ino(),
            size: m.len(),
            mtime: (m.mtime(), m.mtime_nsec()),
            ctime: (m.ctime(), m.ctime_nsec()),
        }))
    }

    pub enum Observation {
        Unchanged,
        Closed,
        Changed,
    }

    pub struct Watch {
        fd: OwnedFd,
        journal: Option<Identity>,
        lockfile: Option<Identity>,
    }

    impl Watch {
        pub fn start(root: &Path, exists: bool) -> io::Result<Self> {
            let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK)?;
            let flags = WatchFlags::ATTRIB
                | WatchFlags::MODIFY
                | WatchFlags::CLOSE_WRITE
                | WatchFlags::DELETE_SELF
                | WatchFlags::MOVE_SELF
                | WatchFlags::DONT_FOLLOW;
            let journal = identify(&root.join(JOURNAL))?;
            let lockfile = identify(&root.join(LOCKFILE))?;
            if journal.is_none() || lockfile.is_some() != exists {
                return Err(io::Error::other("State revision unavailable"));
            }
            inotify::add_watch(&fd, root.join(JOURNAL), flags)?;
            if exists {
                inotify::add_watch(&fd, root.join(LOCKFILE), flags)?;
            }
            Ok(Self {
                fd,
                journal,
                lockfile,
            })
        }

        pub fn inspect(&self, root: &Path) -> Observation {
            if identify(&root.join(JOURNAL)).ok().as_ref() != Some(&self.journal)
                || identify(&root.join(LOCKFILE)).ok().as_ref() != Some(&self.lockfile)
            {
                return Observation::Changed;
            }
            let mut buffer = [MaybeUninit::uninit(); 512];
            let mut reader = inotify::Reader::new(&self.fd, &mut buffer);
            let mut result = Observation::Unchanged;
            // A writable descriptor opened before the watch can close later,
            // e.g. after another thread forks. CLOSE_WRITE alone says nothing
            // about bytes written. Rehash both files in that case. Inspect
            // every queued event and fail closed on a continuous stream.
            for _ in 0..32 {
                match reader.next() {
                    Ok(event) if event.events() == inotify::ReadFlags::CLOSE_WRITE => {
                        result = Observation::Closed;
                    }
                    Err(rustix::io::Errno::AGAIN) => return result,
                    _ => return Observation::Changed,
                }
            }
            Observation::Changed
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        hash::digest,
        paths::{JOURNAL, LOCKFILE},
    };
    use std::fs;

    #[cfg(target_os = "linux")]
    #[test]
    fn closing_a_writable_descriptor_does_not_invalidate_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonical(dir.path()).unwrap();
        let lock = ProjectLock::acquire(&root).unwrap();
        let marker = root.join(JOURNAL);
        fs::write(&marker, "marker").unwrap();
        let handle = fs::OpenOptions::new().write(true).open(&marker).unwrap();
        let guard = Batch::start(&lock, digest("marker"), None).unwrap();
        guard.verify().unwrap();
        drop(handle);
        guard.verify().unwrap();
        guard.verify().unwrap();
        // Rewriting even the same bytes is a different event.
        fs::write(&marker, "marker").unwrap();
        if guard.watch.is_some() {
            assert!(guard.verify().is_err());
        }
    }

    #[test]
    fn refuses_same_size_edits_and_replacements_between_files() {
        for replace in [false, true] {
            for target in [JOURNAL, LOCKFILE] {
                let dir = tempfile::tempdir().unwrap();
                let root = crate::paths::canonical(dir.path()).unwrap();
                let lock = ProjectLock::acquire(&root).unwrap();
                fs::write(root.join(JOURNAL), "marker").unwrap();
                fs::write(root.join(LOCKFILE), "before").unwrap();
                let guard = Batch::start(&lock, digest("marker"), Some(digest("before"))).unwrap();
                guard.verify().unwrap();
                if replace {
                    fs::rename(root.join(target), root.join("renamed")).unwrap();
                }
                fs::write(root.join(target), "edited").unwrap();
                assert!(guard.verify().is_err());
            }
        }
    }
}
