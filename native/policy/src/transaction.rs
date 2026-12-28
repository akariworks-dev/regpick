//! Durable phases, including the crash window after lockfile publication
//! and before its journal marker. Recovery decisions use exact byte digests.
use crate::{Digest, same};
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step { Journal, Files, Lockfile, Packages }

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Recovery { Stop, RollbackFiles, RollbackFull, WarnPackages, Cleanup }

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Restore { Stop, AlreadyRestored, RestoreBytes, RemoveCreated }

pub fn next(step: Step, install: bool) -> (result: Option<Step>)
    ensures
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
    ensures ok == (a == b),
{
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => same(&x, &y),
        _ => false,
    }
}

/// A commit without an acknowledged lockfile is rolled back. Only the
/// Files phase can see either side of the lockfile replacement.
pub fn recover(
    step: Step, install: bool, before: Option<Digest>, after: Digest, current: Option<Digest>,
) -> (r: Recovery)
    ensures
        (r == Recovery::RollbackFiles) == (step == Step::Journal && current == before),
        (r == Recovery::RollbackFull) ==
            (step == Step::Files && (current == before || current == Some(after))),
        (r == Recovery::WarnPackages) ==
            (step == Step::Lockfile && install && current == Some(after)),
        (r == Recovery::Cleanup) == (current == Some(after)
            && ((step == Step::Packages && install) || (step == Step::Lockfile && !install))),
        current != before && current != Some(after) ==> r == Recovery::Stop,
        (step == Step::Lockfile || step == Step::Packages) && current != Some(after)
            ==> r == Recovery::Stop,
{
    let original = matches_snapshot(before, current);
    let published = matches_snapshot(Some(after), current);
    match step {
        Step::Journal if original => Recovery::RollbackFiles,
        Step::Files if original || published => Recovery::RollbackFull,
        Step::Lockfile if published && install => Recovery::WarnPackages,
        Step::Lockfile if published => Recovery::Cleanup,
        Step::Packages if published && install => Recovery::Cleanup,
        _ => Recovery::Stop,
    }
}

/// Used both in preflight and immediately before each rollback mutation.
/// In particular, a retry after a successful restore never needs backup bytes.
pub fn restore(
    before: Option<Digest>, after: Option<Digest>, current: Option<Digest>,
) -> (r: Restore)
    ensures
        (r == Restore::AlreadyRestored) == (current == before),
        (r == Restore::Stop) == (current != before && current != after),
        (r == Restore::RemoveCreated) ==
            (before.is_none() && after.is_some() && current == after),
        (r == Restore::RestoreBytes) ==
            (before.is_some() && current != before && current == after),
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

}
