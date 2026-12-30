//! Reason about arbitrary transaction prefixes, including a crash during
//! recovery. One slot represents one distinct, journaled project path.
//! None means absence. Successful publications are atomic in this model.
//! Paths, digests, backup availability and actual I/O are checked by Rust.
use super::*;

verus! {

pub ghost struct Journal {
    pub before: Seq<Option<Digest>>,
    pub after: Seq<Option<Digest>>,
    pub old_lock: Option<Digest>,
    pub new_lock: Digest,
    pub install: bool,
}

pub ghost enum Packages {
    Pending,
    Started,
    Finished,
}

pub ghost struct Disk {
    pub marker: Step,
    pub files: Seq<Option<Digest>>,
    pub lock: Option<Digest>,
    pub packages: Packages,
}

/// Advancing the journal is separate from changing the bytes it describes.
pub ghost enum Event {
    Write(int),
    PublishLock,
    BeginPackages,
    FinishPackages,
    Acknowledge(Step),
}

impl Journal {
    pub open spec fn start(self) -> Disk {
        Disk {
            marker: Step::Journal,
            files: self.before,
            lock: self.old_lock,
            packages: Packages::Pending,
        }
    }
}

impl Disk {
    pub open spec fn committed(self) -> bool {
        self.marker == Step::Lockfile || self.marker == Step::Packages
    }

    /// The uncommitted case deliberately allows any mixture of old and
    /// new files. A second interruption can leave exactly such a mixture.
    pub open spec fn consistent(self, j: Journal) -> bool {
        &&& self.files.len() == j.before.len() == j.after.len()
        &&& forall|i: int|
            0 <= i < self.files.len() ==> #[trigger] self.files[i] == j.before[i] || self.files[i]
                == j.after[i]
        &&& self.marker == Step::Journal ==> self.lock == j.old_lock
        &&& self.marker == Step::Files ==> self.lock == j.old_lock || self.lock == Some(j.new_lock)
        &&& self.committed() ==> self.files == j.after && self.lock == Some(j.new_lock)
        &&& self.packages != Packages::Pending ==> self.committed() && j.install
        &&& self.marker == Step::Packages ==> self.packages == Packages::Finished
    }

    pub open spec fn publish(self, j: Journal, event: Event) -> Option<Disk> {
        match event {
            Event::Write(i) if self.marker == Step::Journal && 0 <= i < self.files.len() && i
                < j.after.len() => Some(Disk { files: self.files.update(i, j.after[i]), ..self }),
            Event::PublishLock if self.marker == Step::Files && self.files == j.after => Some(
                Disk { lock: Some(j.new_lock), ..self },
            ),
            Event::BeginPackages if self.marker == Step::Lockfile && j.install && self.packages
                == Packages::Pending => Some(Disk { packages: Packages::Started, ..self }),
            Event::FinishPackages if self.packages == Packages::Started => Some(
                Disk { packages: Packages::Finished, ..self },
            ),
            Event::Acknowledge(marker) if next_rule(self.marker, j.install) == Some(marker)
                && self.files == j.after && (marker != Step::Lockfile || self.lock == Some(
                j.new_lock,
            )) && (marker != Step::Packages || self.packages == Packages::Finished) => Some(
                Disk { marker, ..self },
            ),
            _ => None,
        }
    }

    pub open spec fn decision(self, j: Journal) -> Recovery {
        recovery_rule(self.marker, j.install, j.old_lock, j.new_lock, self.lock)
    }
}

pub proof fn start_consistent(j: Journal)
    requires
        j.before.len() == j.after.len(),
    ensures
        j.start().consistent(j),
{
}

/// Inductive step for every prefix of the writer, including publication
/// of the lockfile before its marker and interruption of package commands.
pub proof fn publication_preserves(j: Journal, s: Disk, e: Event, t: Disk)
    requires
        s.consistent(j),
        s.publish(j, e) == Some(t),
    ensures
        t.consistent(j),
        s.committed() ==> t.committed() && t.files == s.files && t.lock == s.lock,
        t.packages != Packages::Pending ==> t.committed() && j.install,
{
    match e {
        Event::Write(i) => {
            assert forall|k: int| 0 <= k < t.files.len() implies #[trigger] t.files[k]
                == j.before[k] || t.files[k] == j.after[k] by {
                if k != i {
                    assert(t.files[k] == s.files[k]);
                }
            }
        },
        _ => {},
    }
}

impl Disk {
    /// Preflight and publication use the same rule on freshly read digests.
    pub open spec fn undo_file(self, j: Journal, i: int) -> Option<Disk> {
        if !(0 <= i < self.files.len() && i < j.before.len() && i < j.after.len()) || !(
        self.decision(j) is Rollback) {
            None
        } else {
            match restore_rule(j.before[i], j.after[i], self.files[i]) {
                Restore::AlreadyRestored => Some(self),
                Restore::RemoveCreated => Some(Disk { files: self.files.update(i, None), ..self }),
                Restore::RestoreBytes => Some(
                    Disk { files: self.files.update(i, j.before[i]), ..self },
                ),
                Restore::Stop => None,
            }
        }
    }

    pub open spec fn undo_lock(self, j: Journal) -> Option<Disk> {
        if self.files != j.before {
            None
        } else {
            match self.decision(j) {
                Recovery::Rollback(LockUndo::Keep) => Some(self),
                Recovery::Rollback(LockUndo::Replace) => Some(Disk { lock: j.old_lock, ..self }),
                Recovery::Rollback(LockUndo::Remove) => Some(Disk { lock: None, ..self }),
                _ => None,
            }
        }
    }
}

pub proof fn interrupted_recovery(j: Journal, s: Disk, i: int)
    requires
        s.consistent(j),
        !s.committed(),
        0 <= i < s.files.len(),
    ensures
        s.undo_file(j, i).is_some(),
        ({
            let t = s.undo_file(j, i).unwrap();
            &&& t.consistent(j)
            &&& t.decision(j) == s.decision(j)
            &&& t.files == s.files.update(i, j.before[i])
            &&& t.undo_file(j, i) == Some(t)
        }),
{
    assert(s.files[i] == j.before[i] || s.files[i] == j.after[i]);
    let t = s.undo_file(j, i).unwrap();
    if s.files[i] == j.before[i] {
        assert(s.files.update(i, j.before[i]) =~= s.files);
    }
    assert forall|k: int| 0 <= k < t.files.len() implies #[trigger] t.files[k] == j.before[k]
        || t.files[k] == j.after[k] by {
        if k != i {
            assert(t.files[k] == s.files[k]);
        }
    }
}

/// A third observed value cannot be overwritten by this recovery.
/// No consistency assumption about earlier journaled files is needed.
pub proof fn refuse_later_edits(j: Journal, s: Disk)
    ensures
        s.lock != j.old_lock && s.lock != Some(j.new_lock) ==> s.decision(j) == Recovery::Stop,
        forall|i: int|
            0 <= i < s.files.len() && i < j.before.len() && i < j.after.len() && s.files[i]
                != j.before[i] && s.files[i] != j.after[i] ==> #[trigger] s.undo_file(
                j,
                i,
            ).is_none(),
{
}

impl Disk {
    /// File slots are in rollback order: backups, then creations. A crash
    /// leaves the marker in place, so the next attempt starts at zero.
    pub open spec fn rollback_from(self, j: Journal, at: int) -> Option<Disk>
        decreases j.before.len() - at,
    {
        if at >= j.before.len() {
            self.undo_lock(j)
        } else {
            match self.undo_file(j, at) {
                Some(t) => t.rollback_from(j, at + 1),
                None => None,
            }
        }
    }

    pub open spec fn finish(self, j: Journal) -> Option<Disk> {
        match self.decision(j) {
            Recovery::Stop => None,
            Recovery::Rollback(_) => self.rollback_from(j, 0),
            Recovery::WarnPackages | Recovery::Cleanup => Some(self),
        }
    }
}

/// With an intact original for each replacement, every mixed prefix
/// converges to the original digest or absence in every slot and the lockfile.
pub proof fn rollback_reaches_original(j: Journal, s: Disk, at: int)
    requires
        s.consistent(j),
        !s.committed(),
        0 <= at <= s.files.len(),
        forall|k: int| 0 <= k < at ==> #[trigger] s.files[k] == j.before[k],
    ensures
        s.rollback_from(j, at) == Some(Disk { marker: s.marker, ..j.start() }),
    decreases j.before.len() - at,
{
    reveal_with_fuel(Disk::rollback_from, 1);
    if at == s.files.len() {
        assert(s.files =~= j.before);
    } else {
        interrupted_recovery(j, s, at);
        let t = s.undo_file(j, at).unwrap();
        assert forall|k: int| 0 <= k < at + 1 implies #[trigger] t.files[k] == j.before[k] by {
            if k != at {
                assert(t.files[k] == s.files[k]);
            }
        }
        rollback_reaches_original(j, t, at + 1);
    }
}

/// End-to-end result for an arbitrary recoverable snapshot. A package
/// warning is required even if installation finished but its marker did not.
pub proof fn finish_is_consistent(j: Journal, s: Disk)
    requires
        s.consistent(j),
    ensures
        s.decision(j) != Recovery::Stop,
        s.committed() ==> s.finish(j) == Some(s),
        !s.committed() ==> s.finish(j) == Some(Disk { marker: s.marker, ..j.start() }),
        (s.decision(j) == Recovery::WarnPackages) == (s.marker == Step::Lockfile && j.install),
        s.finish(j).is_some(),
        s.finish(j).unwrap().consistent(j),
        s.finish(j).unwrap().finish(j) == s.finish(j),
{
    if !s.committed() {
        rollback_reaches_original(j, s, 0);
        let t = Disk { marker: s.marker, ..j.start() };
        start_consistent(j);
        assert(t.consistent(j));
        rollback_reaches_original(j, t, 0);
    }
}

/// A crash itself leaves the durable state unchanged. A retry may stop
/// after any successful restoration or recheck an earlier slot.
pub ghost enum Operation {
    Forward(Event),
    RetryFile(int),
    RetryLock,
}

impl Journal {
    pub open spec fn replay(self, steps: Seq<Operation>) -> Option<Disk>
        decreases steps.len(),
    {
        if steps.len() == 0 {
            Some(self.start())
        } else {
            match self.replay(steps.drop_last()) {
                None => None,
                Some(s) => match steps.last() {
                    Operation::Forward(e) => s.publish(self, e),
                    Operation::RetryFile(i) => s.undo_file(self, i),
                    Operation::RetryLock => s.undo_lock(self),
                },
            }
        }
    }
}

/// Any finite sequence of admitted publications and interrupted retries
/// has a consistent recovery. No bound on file count or retry count.
pub proof fn any_prefix(j: Journal, steps: Seq<Operation>, disk: Disk)
    requires
        j.before.len() == j.after.len(),
        j.replay(steps) == Some(disk),
    ensures
        disk.consistent(j),
        disk.decision(j) != Recovery::Stop,
        disk.finish(j).is_some(),
        disk.finish(j).unwrap().finish(j) == disk.finish(j),
        disk.committed() ==> disk.finish(j) == Some(disk),
        !disk.committed() ==> disk.finish(j) == Some(Disk { marker: disk.marker, ..j.start() }),
        disk.packages != Packages::Pending ==> disk.committed() && j.install,
        (disk.decision(j) == Recovery::WarnPackages) == (disk.marker == Step::Lockfile
            && j.install),
        next_rule(disk.marker, j.install).is_none() ==> disk.decision(j) == Recovery::Cleanup
            && disk.committed(),
    decreases steps.len(),
{
    reveal_with_fuel(Journal::replay, 1);
    if steps.len() == 0 {
        start_consistent(j);
    } else {
        let earlier = steps.drop_last();
        let s = j.replay(earlier).unwrap();
        any_prefix(j, earlier, s);
        match steps.last() {
            Operation::Forward(e) => publication_preserves(j, s, e, disk),
            Operation::RetryFile(i) => interrupted_recovery(j, s, i),
            Operation::RetryLock => {
                assert(disk.files == s.files);
                assert(disk.lock == j.old_lock);
            },
        }
    }
    finish_is_consistent(j, disk);
}

/// Even an externally edited project must never be rolled back after
/// the lockfile marker. For a changed lockfile we preserve the journal.
pub proof fn never_undo_committed_edits(j: Journal, s: Disk)
    requires
        s.committed(),
    ensures
        s.finish(j) == None || s.finish(j) == Some(s),
        s.lock != Some(j.new_lock) ==> s.decision(j) == Recovery::Stop,
        s.undo_lock(j).is_none(),
        forall|i: int| #[trigger] s.undo_file(j, i).is_none(),
{
}

} // verus!
