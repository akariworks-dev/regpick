use crate::{Digest, Status, same, status};
use vstd::prelude::*;

verus! {

/// An absent claim differs from a claim without hash evidence.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Base { Untracked, Tracked(Option<Digest>) }

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Action { Preserve, Sync, Conflict, Create, Replace }

/// Classify before attempting a merge or allowing a per-file decision.
/// Even a missing working copy stays untouched if upstream did not change.
pub fn classify(
    base: Base, local: Option<Digest>, incoming: Digest, add: bool, overwrite: bool,
) -> (action: Action)
    ensures
        (action == Action::Preserve) ==
            (base == Base::Tracked(Some(incoming)) && !(add && overwrite)),
        action == Action::Sync ==> local == Some(incoming) && base != Base::Untracked,
        action == Action::Create ==> local.is_none() && (overwrite || base == Base::Untracked),
        action == Action::Replace ==> local.is_some() && (overwrite || base == Base::Tracked(local)),
        action == Action::Conflict ==> !overwrite,
        !overwrite && base == Base::Untracked && local.is_some() ==> action == Action::Conflict,
        !overwrite && base == Base::Tracked(None) && local != Some(incoming)
            ==> action == Action::Conflict,
        !overwrite && base == Base::Tracked(local) && local.is_some() && local != Some(incoming)
            ==> action == Action::Replace,
{
    if !(add && overwrite) {
        match base {
            Base::Tracked(expected) => {
                match expected {
                    Some(old) if same(&old, &incoming) => return Action::Preserve,
                    _ => {},
                }
                match local {
                    Some(bytes) if same(&bytes, &incoming) => return Action::Sync,
                    _ => {},
                }
                if !overwrite && !matches!(status(expected, local), Status::Clean) {
                    return Action::Conflict;
                }
            },
            Base::Untracked => {
                if !overwrite && local.is_some() { return Action::Conflict; }
            },
        }
    }
    if local.is_none() { Action::Create } else { Action::Replace }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Removal { Invalid, Missing, KeepUnknown, KeepModified, Delete }

/// Deletion requires positive ownership and byte evidence. Detaching an
/// upstream path on update never grants permission to call this as a removal.
pub fn remove_file(
    previous_owners: usize, remaining_owners: usize, selected_owner: bool,
    expected: Option<Digest>, current: Option<Digest>,
) -> (decision: Removal)
    ensures
        (decision == Removal::Invalid) ==
            (previous_owners != 1 || remaining_owners != 0 || !selected_owner),
        (decision == Removal::Delete) == (
            previous_owners == 1 && remaining_owners == 0 && selected_owner
            && expected.is_some() && current == expected
        ),
        decision == Removal::KeepModified ==> current.is_some() && current != expected,
        decision == Removal::Missing ==> current.is_none(),
        decision == Removal::KeepUnknown ==> expected.is_none(),
{
    if previous_owners != 1 || remaining_owners != 0 || !selected_owner {
        return Removal::Invalid;
    }
    match status(expected, current) {
        Status::Missing => Removal::Missing,
        Status::Clean => Removal::Delete,
        Status::Unknown => Removal::KeepUnknown,
        Status::Modified => Removal::KeepModified,
    }
}

}
