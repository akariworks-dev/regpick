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
use regpick_policy::{Edit, anchored_edits, deletion_costs};
use std::time::Instant;

pub(super) fn stable<'a>(
    base: Lines<'_>,
    other: Lines<'a>,
    removed: usize,
    deadline: Instant,
) -> Option<Vec<Edit<'a>>> {
    let trace = |early| Extreme::trace(base, other, removed, deadline, early);
    anchored_edits(base, other, &trace(true)?, &trace(false)?)
}

struct Extreme {
    /// Prefer early matches in the base and late ones in the other text.
    early: bool,
    deadline: Instant,
    pairs: Vec<(usize, usize)>,
}

impl Extreme {
    fn trace(
        base: Lines<'_>,
        other: Lines<'_>,
        removed: usize,
        deadline: Instant,
        early: bool,
    ) -> Option<Vec<(usize, usize)>> {
        let count = base.len().checked_sub(removed)?;
        let mut path = Self {
            early,
            deadline,
            pairs: Vec::with_capacity(count),
        };
        path.visit(base, other, removed, (0, 0))?;
        (path.pairs.len() == count).then_some(path.pairs)
    }

    fn visit(
        &mut self,
        a: Lines<'_>,
        b: Lines<'_>,
        removed: usize,
        (x, y): (usize, usize),
    ) -> Option<()> {
        if Instant::now() >= self.deadline {
            return None;
        }
        let count = a.len().checked_sub(removed)?;
        let added = b.len().checked_sub(count)?;
        if count == 0 {
            return Some(());
        }
        if removed == 0 || added == 0 {
            return self.embed(a, b, x, y);
        }

        // All optimal cuts are on the middle row. The largest feasible
        // column includes the most matches on the left and can postpone
        // the next one furthest. The smallest gives the opposite extreme.
        let (left, right) = a.split_at(a.len() / 2);
        let (j, drops) = self.cut(left, right, b, removed, added)?;
        self.visit(left, &b[..j], drops, (x, y))?;
        self.visit(right, &b[j..], removed - drops, (x + left.len(), y + j))
    }

    /// The shorter text must be entirely matched. Scan from the
    /// preferred end of the longer text, then record in order.
    fn embed(&mut self, a: Lines<'_>, b: Lines<'_>, x: usize, y: usize) -> Option<()> {
        let adding = a.len() < b.len();
        let (short, long) = if adding { (a, b) } else { (b, a) };
        let indices = regpick_policy::subsequence(short, long, self.early == adding)?;
        self.pairs
            .extend(indices.into_iter().enumerate().map(|(i, j)| {
                if adding {
                    (x + i, y + j)
                } else {
                    (x + j, y + i)
                }
            }));
        Some(())
    }

    fn cut(
        &self,
        left: Lines<'_>,
        right: Lines<'_>,
        other: Lines<'_>,
        removed: usize,
        added: usize,
    ) -> Option<(usize, usize)> {
        let prefix = deletion_costs(left, other, removed, added, false, self)?;
        let suffix = deletion_costs(right, other, removed, added, true, self)?;
        let d = removed + added;
        for offset in 0..=d {
            let k = if self.early { d - offset } else { offset };
            // The column fixes the insertion count once we know the
            // deletions. The two halves must consume the entire budget.
            if prefix[k] + suffix[d - k] == removed {
                let j = (left.len() + k).checked_sub(removed)?;
                return Some((j, prefix[k]));
            }
        }
        None
    }
}

impl regpick_policy::SearchBudget for Extreme {
    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }
}

#[cfg(test)]
mod tests;
