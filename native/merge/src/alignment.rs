//! Find anchors shared by *every* shortest edit script. A forward and
//! backward greedy diff can agree even when a third alignment exists.
//!
//! The k-th match in any longest common subsequence (LCS) cannot be
//! strictly earlier in both texts than another possible k-th match.
//! Joining that prefix to the other suffix would give a longer LCS.
//! Thus at a given rank the leftmost base position and rightmost other
//! position form a possible pair. These extrema increase strictly with
//! rank, so taking them together gives a single valid LCS. The opposite
//! extrema give a second one. Exactly the pairs common at the same rank
//! in both alignments are stable.
//!
//! Use Hirschberg splits with a Myers frontier for each half. The two
//! children partition the edit budget D and halve the base length.
//! Total time is O((N+M)(D+1)), space O(N+M), including output.
use super::Lines;
use regpick_policy::{Edit, SearchBudget, stable_edits};
use std::time::Instant;

struct Deadline(Instant);

impl SearchBudget for Deadline {
    fn expired(&self) -> bool {
        Instant::now() >= self.0
    }
}

pub(super) fn stable<'a>(
    base: Lines<'_>,
    other: Lines<'a>,
    removed: usize,
    deadline: Instant,
) -> Option<Vec<Edit<'a>>> {
    let count = base.len().checked_sub(removed)?;
    stable_edits(base, other, count, &Deadline(deadline))
}

#[cfg(test)]
mod tests;
