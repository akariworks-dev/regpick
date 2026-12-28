//! Classify evidence from a roster. Ready means ready for human review,
//! never permission to apply changes. A definite failure takes precedence
//! over a different, unobserved check.
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Comparison { Current, Changed, Blocked, Unknown }

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Check { Pass, Fail, Unknown }

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Readiness { Current, Ready, Blocked, Incomplete }

#[derive(Clone, Copy, Debug)]
pub struct Gates {
    pub comparison: Comparison,
    pub doctor: Check,
    pub bases: Check,
    pub types: Check,
    pub plugins: Check,
    pub external_problem: bool,
}

impl Gates {
    pub open spec fn failed(self) -> bool {
        self.comparison == Comparison::Blocked || self.doctor == Check::Fail
            || self.bases == Check::Fail || self.types == Check::Fail
            || self.plugins == Check::Fail || self.external_problem
    }

    pub open spec fn complete(self) -> bool {
        self.doctor == Check::Pass && self.bases == Check::Pass && self.types == Check::Pass
            && self.plugins == Check::Pass && !self.external_problem
    }
}

pub fn readiness(g: Gates) -> (r: Readiness)
    ensures
        (r == Readiness::Blocked) == g.failed(),
        (r == Readiness::Ready) == (g.complete() && g.comparison == Comparison::Changed),
        (r == Readiness::Current) == (g.complete() && g.comparison == Comparison::Current),
        (r == Readiness::Incomplete) == (!g.failed() && (!g.complete() || g.comparison == Comparison::Unknown)),
{
    if matches!(g.comparison, Comparison::Blocked)
        || matches!(g.doctor, Check::Fail)
        || matches!(g.bases, Check::Fail)
        || matches!(g.types, Check::Fail)
        || matches!(g.plugins, Check::Fail)
        || g.external_problem {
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

}
