//! kqueue watches open vnodes. Hold both descriptors until the end of
//! the batch and reject any mismatch with the names checked at startup.
use super::{Identity, Observation, StateFile};
use crate::paths::open_regular;
use nix::libc::timespec;
use nix::sys::event::{EvFlags, EventFilter, FilterFlag, KEvent, Kqueue};
use rustix::io::{FdFlags, fcntl_setfd};
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::path::Path;

const NOW: timespec = timespec {
    tv_sec: 0,
    tv_nsec: 0,
};

pub(super) struct Events {
    queue: Kqueue,
    journal: File,
    _lockfile: Option<File>,
}

fn event(file: &File) -> KEvent {
    let changes = FilterFlag::NOTE_DELETE
        | FilterFlag::NOTE_WRITE
        | FilterFlag::NOTE_EXTEND
        | FilterFlag::NOTE_ATTRIB
        | FilterFlag::NOTE_LINK
        | FilterFlag::NOTE_RENAME
        | FilterFlag::NOTE_REVOKE;
    KEvent::new(
        file.as_raw_fd() as usize,
        EventFilter::EVFILT_VNODE,
        EvFlags::EV_ADD | EvFlags::EV_CLEAR,
        changes,
        0,
        0,
    )
}

impl Events {
    pub(super) fn start(journal: &StateFile, lockfile: &StateFile) -> io::Result<Self> {
        let queue = Kqueue::new()?;
        fcntl_setfd(&queue, FdFlags::CLOEXEC)?;
        let register = |path: &Path, expected: &Identity| -> io::Result<File> {
            let file = open_regular(path).map_err(io::Error::other)?;
            if Identity::from(file.metadata()?) != *expected {
                return Err(io::Error::other("State file changed before registration"));
            }
            // With no event slots, a registration error fails the syscall.
            queue.kevent(&[event(&file)], &mut [], Some(NOW))?;
            Ok(file)
        };
        let journal = register(
            &journal.path,
            journal.expected.as_ref().expect("pinned journal"),
        )?;
        let lockfile = lockfile
            .expected
            .as_ref()
            .map(|id| register(&lockfile.path, id))
            .transpose()?;
        Ok(Self {
            queue,
            journal,
            _lockfile: lockfile,
        })
    }

    pub(super) fn poll(&self) -> Observation {
        // Any event is enough to invalidate the snapshot. The zero timeout
        // is essential even when neither file has changed.
        let mut output = [event(&self.journal)];
        match self.queue.kevent(&[], &mut output, Some(NOW)) {
            Ok(0) => Observation::Unchanged,
            Err(nix::errno::Errno::EINTR) => Observation::Recheck,
            _ => Observation::Changed,
        }
    }
}
