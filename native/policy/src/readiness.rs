//! Classify evidence from a roster. Ready means ready for human review,
//! never permission to apply changes. A definite failure takes precedence
//! over a different, unobserved check.
use crate::{Digest, same};
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Comparison {
    Current,
    Changed,
    Blocked,
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Check {
    Pass,
    Fail,
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Readiness {
    Current,
    Ready,
    Blocked,
    Incomplete,
}

#[derive(Clone, Copy, Debug)]
pub struct Gates {
    pub comparison: Comparison,
    pub doctor: Check,
    pub bases: Check,
    pub types: Check,
    pub plugins: Check,
    pub external_problem: bool,
    pub approval_problem: bool,
}

impl Gates {
    pub open spec fn failed(self) -> bool {
        self.comparison == Comparison::Blocked || self.doctor == Check::Fail || self.bases
            == Check::Fail || self.types == Check::Fail || self.plugins == Check::Fail
            || self.external_problem || self.approval_problem
    }

    pub open spec fn complete(self) -> bool {
        self.doctor == Check::Pass && self.bases == Check::Pass && self.types == Check::Pass
            && self.plugins == Check::Pass && !self.external_problem && !self.approval_problem
    }
}

pub fn readiness(g: Gates) -> (r: Readiness)
    ensures
        (r == Readiness::Blocked) == g.failed(),
        (r == Readiness::Ready) == (g.complete() && g.comparison == Comparison::Changed),
        (r == Readiness::Current) == (g.complete() && g.comparison == Comparison::Current),
        (r == Readiness::Incomplete) == (!g.failed() && (!g.complete() || g.comparison
            == Comparison::Unknown)),
{
    if matches!(g.comparison, Comparison::Blocked) || matches!(g.doctor, Check::Fail)
        || matches!(g.bases, Check::Fail) || matches!(g.types, Check::Fail)
        || matches!(g.plugins, Check::Fail) || g.external_problem || g.approval_problem {
        return Readiness::Blocked;
    }
    if matches!(g.doctor, Check::Unknown) || matches!(g.bases, Check::Unknown)
        || matches!(g.types, Check::Unknown) || matches!(g.plugins, Check::Unknown) {
        return Readiness::Incomplete;
    }
    match g.comparison {
        Comparison::Current => Readiness::Current,
        Comparison::Changed => Readiness::Ready,
        _ => Readiness::Incomplete,
    }
}

// Each item in the union of approved and observed external identities
// gets one finding. Missing and explicitly retained items are distinct.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum RevisionMatch {
    Same,
    Missing,
    Retained,
    Unexpected,
    Changed,
}

pub fn compare_revision(expected: Option<Digest>, observed: Option<Option<Digest>>) -> (r:
    RevisionMatch)
    ensures
        (r == RevisionMatch::Missing) == observed.is_none(),
        (r == RevisionMatch::Retained) == (observed == Some(None)),
        (r == RevisionMatch::Same) == (expected.is_some() && observed == Some(expected)),
        (r == RevisionMatch::Unexpected) == (expected.is_none() && observed.is_some()
            && observed.unwrap().is_some()),
        (r == RevisionMatch::Changed) == (expected.is_some() && observed.is_some()
            && observed.unwrap().is_some() && observed != Some(expected)),
{
    match (expected, observed) {
        (_, None) => RevisionMatch::Missing,
        (_, Some(None)) => RevisionMatch::Retained,
        (None, Some(Some(_))) => RevisionMatch::Unexpected,
        (Some(a), Some(Some(b))) => {
            if same(&a, &b) {
                RevisionMatch::Same
            } else {
                RevisionMatch::Changed
            }
        },
    }
}

/// A project may pass a release check only when its reviewed candidate is
/// current, its doctor evidence is healthy and neither revision check failed.
pub fn release_passes(
    current: bool,
    healthy: bool,
    external_problem: bool,
    approval_problem: bool,
) -> (ok: bool)
    ensures
        ok == (current && healthy && !external_problem && !approval_problem),
{
    current && healthy && !external_problem && !approval_problem
}

} // verus!
