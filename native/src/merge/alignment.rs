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
use super::{Lines, Placement};
use std::time::Instant;

pub(super) fn stable(
    base: Lines<'_>,
    other: Lines<'_>,
    removed: usize,
    deadline: Instant,
) -> Option<Vec<Placement>> {
    let count = base.len() - removed;
    let trace = |early| {
        let mut path = Extreme {
            early,
            deadline,
            pairs: Vec::with_capacity(count),
        };
        path.visit(base, other, removed, (0, 0))?;
        (path.pairs.len() == count).then_some(path.pairs)
    };
    let mut placements = vec![Placement::Deleted; base.len()];
    for ((i, j), alternative) in trace(true)?.into_iter().zip(trace(false)?) {
        // Only one mark per ambiguous gap is needed by anchors(). Each
        // alternative is between the same two stable base positions.
        placements[i] = if (i, j) == alternative {
            Placement::At(j)
        } else {
            Placement::Uncertain
        };
    }
    Some(placements)
}

struct Extreme {
    /// Prefer early matches in the base and late ones in the other text.
    early: bool,
    deadline: Instant,
    pairs: Vec<(usize, usize)>,
}

impl Extreme {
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
        let start = self.pairs.len();
        let adding = a.len() < b.len();
        let (short, long) = if adding { (a, b) } else { (b, a) };
        let reverse = self.early == adding;
        let index = |i: usize, n: usize| if reverse { n - 1 - i } else { i };
        let mut cursor = 0;
        for i in 0..short.len() {
            let i = index(i, short.len());
            let next = (cursor..long.len()).find(|&j| short[i] == long[index(j, long.len())])?;
            let j = index(next, long.len());
            self.pairs.push(if adding {
                (x + i, y + j)
            } else {
                (x + j, y + i)
            });
            cursor = next + 1;
        }
        if reverse {
            self.pairs[start..].reverse();
        }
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
        let prefix = costs::<false>(left, other, removed, added, self.deadline)?;
        let suffix = costs::<true>(right, other, removed, added, self.deadline)?;
        let d = removed + added;
        for offset in 0..=d {
            let k = if self.early { d - offset } else { offset };
            if prefix[k] + suffix[d - k] == d {
                let j = left.len() + k - removed;
                let drops = (prefix[k] + left.len() - j) / 2;
                return Some((j, drops));
            }
        }
        None
    }
}

/// Minimum cost to reach each column of the last row inside the edit
/// band. At (r,s) store the furthest x after r deletions and s insertions.
/// Each move advances from the better predecessor and greedily follows
/// matches. Distance cannot decrease along a diagonal. Its first frontier
/// reaching the last row thus gives that cell's exact minimum cost.
fn costs<const REVERSE: bool>(
    a: Lines<'_>,
    b: Lines<'_>,
    removed: usize,
    added: usize,
    deadline: Instant,
) -> Option<Vec<usize>> {
    let mut result = vec![removed + added + 1; removed + added + 1];
    let mut frontier = vec![0; added + 1];
    for r in 0..=removed.min(a.len()) {
        if Instant::now() >= deadline {
            return None;
        }
        for s in 0..=added.min(b.len()) {
            let mut x = frontier[s] + usize::from(r > 0);
            if s > 0 {
                x = x.max(frontier[s - 1]);
            }
            let mut y = x - r + s;
            while x < a.len() && y < b.len() {
                let equal = if REVERSE {
                    a[a.len() - x - 1] == b[b.len() - y - 1]
                } else {
                    a[x] == b[y]
                };
                if !equal {
                    break;
                }
                x += 1;
                y += 1;
            }
            frontier[s] = x;
            if x >= a.len() && a.len() - r + s <= b.len() {
                let k = removed - r + s;
                result[k] = result[k].min(r + s);
            }
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests;
