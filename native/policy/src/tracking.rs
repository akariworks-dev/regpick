use crate::{Digest, same};
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Evidence { AlreadyTracked, WorkingTree, Git, Missing, NotInCommit, Mismatch }

/// When Git is requested, a missing blob must not fall back to a matching
/// working file. Existing components must use their own prior evidence.
pub fn evidence(
    existing: bool,
    stored: Option<Digest>,
    local: Option<Digest>,
    from_git: bool,
    original: Option<Digest>,
    incoming: Digest,
) -> (proof_source: Evidence)
    ensures
        (proof_source == Evidence::AlreadyTracked) == (existing && stored == Some(incoming)),
        (proof_source == Evidence::WorkingTree) == (
            !existing && !from_git && local == Some(incoming)
        ),
        (proof_source == Evidence::Git) == (
            !existing && from_git && local.is_some() && original == Some(incoming)
        ),
        (proof_source == Evidence::Missing) == (!existing && local.is_none()),
        (proof_source == Evidence::NotInCommit) == (
            !existing && local.is_some() && from_git && original.is_none()
        ),
        proof_source == Evidence::Mismatch ==> (
            (existing && stored != Some(incoming))
            || (!existing && (if from_git { original } else { local }) != Some(incoming))
        ),
{
    if existing {
        return match stored {
            Some(old) if same(&old, &incoming) => Evidence::AlreadyTracked,
            _ => Evidence::Mismatch,
        };
    }
    let working = match local {
        None => return Evidence::Missing,
        Some(found) => found,
    };
    if from_git {
        return match original {
            None => Evidence::NotInCommit,
            Some(blob) if same(&blob, &incoming) => Evidence::Git,
            _ => Evidence::Mismatch,
        };
    }
    if same(&working, &incoming) { Evidence::WorkingTree } else { Evidence::Mismatch }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tracking { NoFiles, PathsChanged, Unverified, AlreadyTracked, Record }

/// Fold a component into a batch starting at AlreadyTracked. A blocker
/// survives every later component, including one with a verified original.
pub fn track_batch(prior: Tracking, item: Tracking) -> (outcome: Tracking)
    ensures
        (outcome == Tracking::AlreadyTracked) ==
            (prior == Tracking::AlreadyTracked && item == Tracking::AlreadyTracked),
        (outcome == Tracking::Record) == (
            (prior == Tracking::Record || prior == Tracking::AlreadyTracked)
            && (item == Tracking::Record || item == Tracking::AlreadyTracked)
            && (prior == Tracking::Record || item == Tracking::Record)
        ),
        prior != Tracking::AlreadyTracked && prior != Tracking::Record ==> outcome == prior,
        (prior == Tracking::AlreadyTracked || prior == Tracking::Record)
            && item != Tracking::AlreadyTracked && item != Tracking::Record ==> outcome == item,
{
    match (prior, item) {
        (Tracking::AlreadyTracked, _) => item,
        (Tracking::Record, Tracking::AlreadyTracked) => prior,
        (Tracking::Record, _) => item,
        _ => prior,
    }
}

pub fn track_record(
    existing: bool, files: usize, paths_changed: bool, verified: usize,
) -> (outcome: Tracking)
    ensures
        (outcome == Tracking::Record) == (!existing && files > 0 && verified == files),
        (outcome == Tracking::AlreadyTracked) ==
            (existing && !paths_changed && files > 0 && verified == files),
        outcome == Tracking::PathsChanged ==> existing && files > 0 && paths_changed,
        outcome == Tracking::Unverified ==> verified != files,
        (outcome == Tracking::NoFiles) == (files == 0),
{
    if files == 0 { Tracking::NoFiles }
    else if existing && paths_changed { Tracking::PathsChanged }
    else if verified != files { Tracking::Unverified }
    else if existing { Tracking::AlreadyTracked }
    else { Tracking::Record }
}

}
