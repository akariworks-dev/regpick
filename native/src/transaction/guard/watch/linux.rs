use super::{Observation, StateFile};
use rustix::fs::inotify::{self, CreateFlags, WatchFlags};
use std::io;
use std::mem::MaybeUninit;
use std::os::fd::OwnedFd;

pub(super) struct Events {
    fd: OwnedFd,
}

impl Events {
    pub(super) fn start(journal: &StateFile, lockfile: &StateFile) -> io::Result<Self> {
        let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK)?;
        let flags = WatchFlags::ATTRIB
            | WatchFlags::MODIFY
            | WatchFlags::CLOSE_WRITE
            | WatchFlags::DELETE_SELF
            | WatchFlags::MOVE_SELF
            | WatchFlags::DONT_FOLLOW;
        inotify::add_watch(&fd, &journal.path, flags)?;
        if lockfile.expected.is_some() {
            inotify::add_watch(&fd, &lockfile.path, flags)?;
        }
        Ok(Self { fd })
    }

    pub(super) fn poll(&self) -> Observation {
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
                    result = Observation::Recheck;
                }
                Err(rustix::io::Errno::AGAIN) => return result,
                _ => return Observation::Changed,
            }
        }
        Observation::Changed
    }
}
