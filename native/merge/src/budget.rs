//! The work measure counts allocated frontier cells per row and lines
//! visited by recursive subproblems. It is independent of CPU speed. It is
//! not a count of individual comparisons inside a matching run, which is
//! bounded separately by the input length and the edit band.
use regpick_policy::{SearchBudget, reserve};
use std::cell::Cell;
use std::time::{Duration, Instant};

/// Incomplete analyses cannot be reviewed, overridden, or used in a plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Aborted {
    Work,
    Deadline,
}

/// Shared by the two sides of one merge. Display patches get their own
/// budget and cannot change the approved operation.
pub(super) const WORK: usize = 16 * 1024 * 1024;
const WATCHDOG: Duration = Duration::from_secs(30);

pub(super) struct Budget<'a> {
    remaining: Cell<Option<usize>>,
    interrupted: Cell<bool>,
    stop: &'a dyn Fn() -> bool,
}

impl<'a> Budget<'a> {
    pub fn new(work: usize, stop: &'a dyn Fn() -> bool) -> Self {
        Self {
            remaining: Cell::new(Some(work)),
            interrupted: Cell::new(false),
            stop,
        }
    }

    pub fn run<T>(f: impl FnOnce(&Budget<'_>) -> T) -> Result<T, Aborted> {
        let start = Instant::now();
        let stop = || start.elapsed() >= WATCHDOG;
        Budget::new(WORK, &stop).evaluate(f)
    }

    pub fn evaluate<T>(&self, f: impl FnOnce(&Budget<'_>) -> T) -> Result<T, Aborted> {
        let value = f(self);
        // Check even after the last row, including comparison and rendering.
        if self.charge(0) {
            Ok(value)
        } else if self.interrupted.get() {
            Err(Aborted::Deadline)
        } else {
            Err(Aborted::Work)
        }
    }
}

impl SearchBudget for Budget<'_> {
    fn charge(&self, units: usize) -> bool {
        if self.remaining.get().is_none() {
            return false;
        }
        if (self.stop)() {
            self.interrupted.set(true);
            self.remaining.set(None);
            return false;
        }
        let after = reserve(self.remaining.get(), units);
        self.remaining.set(after);
        after.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_boundary_and_sticky_refusal() {
        let budget = Budget::new(4, &|| false);
        assert!(budget.charge(1));
        assert!(budget.charge(3));
        assert_eq!(budget.evaluate(|_| 7), Ok(7));
        assert!(!budget.charge(1));
        assert!(!budget.charge(0));
        assert_eq!(budget.evaluate(|_| 7), Err(Aborted::Work));
    }
}
