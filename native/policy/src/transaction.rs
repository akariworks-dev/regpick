//! Durable phases, including the crash window after lockfile publication
//! and before its journal marker. Recovery decisions use exact byte digests.
use crate::{Digest, same};
use vstd::prelude::*;

pub mod crash;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Journal,
    Files,
    Lockfile,
    Packages,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Recovery {
    Stop,
    Rollback(LockUndo),
    WarnPackages,
    Cleanup,
}

/// The lockfile is restored last, after all ordinary project targets.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LockUndo {
    Keep,
    Replace,
    Remove,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Restore {
    Stop,
    AlreadyRestored,
    RestoreBytes,
    RemoveCreated,
}

pub open spec fn next_rule(step: Step, install: bool) -> Option<Step> {
    if step == Step::Journal {
        Some(Step::Files)
    } else if step == Step::Files {
        Some(Step::Lockfile)
    } else if step == Step::Lockfile && install {
        Some(Step::Packages)
    } else {
        None
    }
}

pub fn next(step: Step, install: bool) -> (result: Option<Step>)
    ensures
        result == next_rule(step, install),
        (result == Some(Step::Files)) == (step == Step::Journal),
        (result == Some(Step::Lockfile)) == (step == Step::Files),
        (result == Some(Step::Packages)) == (step == Step::Lockfile && install),
        result.is_none() == (step == Step::Packages || (step == Step::Lockfile && !install)),
{
    match step {
        Step::Journal => Some(Step::Files),
        Step::Files => Some(Step::Lockfile),
        Step::Lockfile if install => Some(Step::Packages),
        _ => None,
    }
}

pub fn matches_snapshot(a: Option<Digest>, b: Option<Digest>) -> (ok: bool)
    ensures
        ok == (a == b),
{
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => same(&x, &y),
        _ => false,
    }
}

pub open spec fn recovery_rule(
    step: Step,
    install: bool,
    before: Option<Digest>,
    after: Digest,
    current: Option<Digest>,
) -> Recovery {
    if step == Step::Journal || step == Step::Files {
        if current == before {
            Recovery::Rollback(LockUndo::Keep)
        } else if step == Step::Files && current == Some(after) {
            if before.is_some() {
                Recovery::Rollback(LockUndo::Replace)
            } else {
                Recovery::Rollback(LockUndo::Remove)
            }
        } else {
            Recovery::Stop
        }
    } else if current != Some(after) || (step == Step::Packages && !install) {
        Recovery::Stop
    } else if step == Step::Lockfile && install {
        Recovery::WarnPackages
    } else {
        Recovery::Cleanup
    }
}

/// A commit without an acknowledged lockfile is rolled back. Only the
/// Files phase can see either side of the lockfile replacement.
pub fn recover(
    step: Step,
    install: bool,
    before: Option<Digest>,
    after: Digest,
    current: Option<Digest>,
) -> (r: Recovery)
    ensures
        r == recovery_rule(step, install, before, after, current),
        (r == Recovery::Rollback(LockUndo::Keep)) == ((step == Step::Journal || step == Step::Files)
            && current == before),
        (r == Recovery::Rollback(LockUndo::Replace)) == (step == Step::Files && current == Some(
            after,
        ) && current != before && before.is_some()),
        (r == Recovery::Rollback(LockUndo::Remove)) == (step == Step::Files && current == Some(
            after,
        ) && before.is_none()),
        (r == Recovery::WarnPackages) == (step == Step::Lockfile && install && current == Some(
            after,
        )),
        (r == Recovery::Cleanup) == (current == Some(after) && ((step == Step::Packages && install)
            || (step == Step::Lockfile && !install))),
        current != before && current != Some(after) ==> r == Recovery::Stop,
        (step == Step::Lockfile || step == Step::Packages) && current != Some(after) ==> r
            == Recovery::Stop,
{
    match step {
        Step::Journal if matches_snapshot(before, current) => Recovery::Rollback(LockUndo::Keep),
        Step::Files => match restore(before, Some(after), current) {
            Restore::AlreadyRestored => Recovery::Rollback(LockUndo::Keep),
            Restore::RestoreBytes => Recovery::Rollback(LockUndo::Replace),
            Restore::RemoveCreated => Recovery::Rollback(LockUndo::Remove),
            Restore::Stop => Recovery::Stop,
        },
        Step::Lockfile if matches_snapshot(Some(after), current) => {
            if install {
                Recovery::WarnPackages
            } else {
                Recovery::Cleanup
            }
        },
        Step::Packages if install && matches_snapshot(Some(after), current) => Recovery::Cleanup,
        _ => Recovery::Stop,
    }
}

pub open spec fn restore_rule(
    before: Option<Digest>,
    after: Option<Digest>,
    current: Option<Digest>,
) -> Restore {
    if current == before {
        Restore::AlreadyRestored
    } else if current != after {
        Restore::Stop
    } else if before.is_none() {
        Restore::RemoveCreated
    } else {
        Restore::RestoreBytes
    }
}

/// Used both in preflight and immediately before each rollback mutation.
/// In particular, a retry after a successful restore never needs backup bytes.
pub fn restore(before: Option<Digest>, after: Option<Digest>, current: Option<Digest>) -> (r:
    Restore)
    ensures
        r == restore_rule(before, after, current),
        (r == Restore::AlreadyRestored) == (current == before),
        (r == Restore::Stop) == (current != before && current != after),
        (r == Restore::RemoveCreated) == (before.is_none() && after.is_some() && current == after),
        (r == Restore::RestoreBytes) == (before.is_some() && current != before && current == after),
{
    if matches_snapshot(current, before) {
        Restore::AlreadyRestored
    } else if !matches_snapshot(current, after) {
        Restore::Stop
    } else if before.is_none() {
        Restore::RemoveCreated
    } else {
        Restore::RestoreBytes
    }
}

} // verus!
