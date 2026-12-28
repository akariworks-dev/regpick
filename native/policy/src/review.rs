//! An identity names the reviewed evidence. Matching it never substitutes
//! for consent, conflict resolution or a fresh filesystem check.
use crate::{Digest, same};
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ReviewAction {
    Inspect,
    ShowId,
    Stale,
    Continue,
}

/// An absent compiler observation means no check was requested. A failed
/// or incomplete requested check must never disclose an approvable plan.
/// A registry candidate remains read-only even with a matching digest.
pub fn review_plan(
    live: bool,
    candidate: bool,
    checked: Option<bool>,
    expected: Option<Digest>,
    actual: Option<Digest>,
) -> (action: ReviewAction)
    ensures
        (action == ReviewAction::ShowId) == (!live && !candidate && actual.is_some()
            && expected.is_none() && checked != Some(false)),
        (action == ReviewAction::Continue) == (live && !candidate && checked.is_none() && (
        expected.is_none() || expected == actual)),
        (action == ReviewAction::Stale) == (live && !candidate && checked.is_none()
            && expected.is_some() && expected != actual),
        candidate ==> action == ReviewAction::Inspect,
        checked == Some(false) ==> action == ReviewAction::Inspect,
        expected.is_some() && action == ReviewAction::Continue ==> actual.is_some() && actual
            == expected,
{
    if candidate {
        return ReviewAction::Inspect;
    }
    if !live {
        return if actual.is_some() && expected.is_none() && !matches!(checked, Some(false)) {
            ReviewAction::ShowId
        } else {
            ReviewAction::Inspect
        };
    }
    if checked.is_some() {
        return ReviewAction::Inspect;
    }
    match (expected, actual) {
        (None, _) => ReviewAction::Continue,
        (Some(wanted), Some(found)) if same(&wanted, &found) => ReviewAction::Continue,
        _ => ReviewAction::Stale,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum WriteAction {
    Stale,
    Denied,
    ProjectOnly,
    WithPackages,
}

/// SDK writers require a matching *ready* plan and explicit project
/// consent. A refusal to install required packages blocks the entire
/// transaction, including saving originals. Offline plans run no command.
pub fn reviewed_write(
    expected: Digest,
    ready: Option<Digest>,
    project_consent: bool,
    needs_install: bool,
    package_consent: bool,
) -> (action: WriteAction)
    ensures
        (action == WriteAction::Stale) == (ready != Some(expected)),
        (action == WriteAction::Denied) == (ready == Some(expected) && (!project_consent || (
        needs_install && !package_consent))),
        (action == WriteAction::ProjectOnly) == (ready == Some(expected) && project_consent
            && !needs_install),
        (action == WriteAction::WithPackages) == (ready == Some(expected) && project_consent
            && needs_install && package_consent),
        (action == WriteAction::ProjectOnly || action == WriteAction::WithPackages)
            ==> ready.is_some() && ready == Some(expected) && project_consent && (needs_install
            ==> package_consent),
{
    let Some(found) = ready else {
        return WriteAction::Stale;
    };
    if !same(&expected, &found) {
        WriteAction::Stale
    } else if !project_consent || (needs_install && !package_consent) {
        WriteAction::Denied
    } else if needs_install {
        WriteAction::WithPackages
    } else {
        WriteAction::ProjectOnly
    }
}

} // verus!
