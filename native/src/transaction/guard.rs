//! Pin the two state revisions across a file batch. Hash at both boundaries.
//! Between them check identity and kernel change notifications on Linux
//! and macOS. Without watches, hash again before every mutation.
use super::journal;
use crate::error::Result;
use crate::lock::ProjectLock;
use regpick_policy::Digest;

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod watch;

pub struct Batch<'a> {
    lock: &'a ProjectLock,
    revision: Digest,
    expected: Option<Digest>,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    watch: Option<watch::Watch>,
}

impl<'a> Batch<'a> {
    pub fn start(
        lock: &'a ProjectLock,
        revision: Digest,
        expected: Option<Digest>,
    ) -> Result<Self> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let watch = watch::Watch::start(&lock.root, expected.is_some()).ok();
        journal::guard(lock, revision, expected)?;
        Ok(Self {
            lock,
            revision,
            expected,
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            watch,
        })
    }

    pub fn verify(&self) -> Result<()> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(watch) = &self.watch {
            self.lock.verify()?;
            return match watch.inspect() {
                watch::Observation::Unchanged => Ok(()),
                watch::Observation::Recheck => self.full_check(),
                watch::Observation::Changed => {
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
    fn fallback_rehashes_both_files_even_if_their_length_is_unchanged() {
        let project = tempfile::tempdir().unwrap();
        let root = crate::paths::canonical(project.path()).unwrap();
        let lock = ProjectLock::acquire(&root).unwrap();
        let guard = Batch {
            lock: &lock,
            revision: digest("pending"),
            expected: Some(digest("before")),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            watch: None,
        };
        for (file, edit) in [(JOURNAL, "changed"), (LOCKFILE, "edited")] {
            fs::write(root.join(JOURNAL), "pending").unwrap();
            fs::write(root.join(LOCKFILE), "before").unwrap();
            guard.verify().unwrap();
            fs::write(root.join(file), edit).unwrap();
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
