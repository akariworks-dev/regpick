//! Myers' shortest line edit distance and deterministic script reconstruction.
//! Previews use jsdiff's tie breaking. Merge handles ambiguous matches in
//! the verified policy crate. Here we retain one midpoint
//! per diagonal and recompute each half instead of keeping a quadratic trace.
use regpick_policy::SearchBudget;

#[derive(Clone, Copy, Default)]
struct Point {
    old: usize,
    new: usize,
}

#[derive(Clone, Copy, Default)]
struct Path {
    end: Point,
    middle: Point,
}

impl Path {
    fn extend<T: Eq>(&mut self, old: &[T], new: &[T]) {
        let p = &mut self.end;
        while p.old < old.len() && p.new < new.len() && old[p.old] == new[p.new] {
            p.old += 1;
            p.new += 1;
        }
    }
}

/// A row contains one furthest path per reachable diagonal. At distance
/// d, r removals imply d-r additions and diagonal 2r-d. A path reaching
/// an edge bounds the next row, including long insert-only tails.
fn search<T: Eq>(
    old: &[T],
    new: &[T],
    limit: usize,
    midpoint: usize,
    budget: &impl SearchBudget,
) -> Option<(usize, Point)> {
    let (n, m) = (old.len(), new.len());
    let mut origin = Path::default();
    origin.extend(old, new);
    if origin.end.old == n || origin.end.new == m {
        let d = n.abs_diff(m);
        return (d <= limit).then_some((d, origin.end));
    }
    let mut prev = vec![origin];
    let mut next = Vec::new();
    let mut offset = 0;
    let (mut lo, mut hi) = (0usize, 1usize);
    for depth in 1..=limit {
        if !budget.charge(hi - lo + 1) {
            return None;
        }
        next.clear();
        let lower = lo;
        let upper = hi;
        hi += 1;
        for removed in lower..=upper {
            let from = |i: usize| prev.get(i.checked_sub(offset)?).copied();
            let delete = removed
                .checked_sub(1)
                .and_then(from)
                .filter(|p| p.end.old < n);
            let insert = from(removed).filter(|p| p.end.new < m);
            // Prefer a removal when the predecessor positions tie.
            let mut path = match (delete, insert) {
                (Some(mut path), alt) if alt.is_none_or(|a| path.end.old >= a.end.old) => {
                    path.end.old += 1;
                    path
                }
                (_, Some(mut path)) => {
                    path.end.new += 1;
                    path
                }
                _ => return None,
            };
            path.extend(old, new);
            if depth == midpoint {
                path.middle = path.end;
            }
            if path.end.old == n && path.end.new == m {
                return Some((depth, path.middle));
            }
            if path.end.old == n {
                hi = hi.min(removed);
            }
            if path.end.new == m {
                lo = lo.max(removed + 1);
            }
            next.push(path);
        }
        offset = lower;
        std::mem::swap(&mut prev, &mut next);
    }
    None
}

fn distance<T: Eq>(
    old: &[T],
    new: &[T],
    limit: usize,
    budget: &impl SearchBudget,
) -> Option<usize> {
    search(old, new, limit, 0, budget).map(|p| p.0)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Line {
    Keep,
    Delete,
    Insert,
}

fn emit<T: Eq>(
    old: &[T],
    new: &[T],
    d: usize,
    budget: &impl SearchBudget,
    out: &mut Vec<Line>,
) -> Option<()> {
    if !budget.charge(old.len() + new.len()) {
        return None;
    }
    if d == old.len() + new.len() {
        out.extend(std::iter::repeat_n(Line::Delete, old.len()));
        out.extend(std::iter::repeat_n(Line::Insert, new.len()));
    } else if d == old.len().abs_diff(new.len()) {
        // One side is a subsequence. Greedy matches are the first path.
        let (long, short, change) = if old.len() > new.len() {
            (old, new, Line::Delete)
        } else {
            (new, old, Line::Insert)
        };
        let mut i = 0;
        for line in long {
            if short.get(i) == Some(line) {
                i += 1;
                out.push(Line::Keep);
            } else {
                out.push(change);
            }
        }
        if i != short.len() {
            return None;
        }
    } else {
        let left = d / 2;
        let (_, cut) = search(old, new, d, left, budget)?;
        emit(&old[..cut.old], &new[..cut.new], left, budget, out)?;
        emit(&old[cut.old..], &new[cut.new..], d - left, budget, out)?;
    }
    Some(())
}

/// Each level partitions the input, halving the edit distance D. The
/// total cost is O((N+M)(D+1)) comparisons and O(N+M) space including
/// the script. The frontier is dropped before either recursive call.
pub fn script<T: Eq>(old: &[T], new: &[T], budget: &impl SearchBudget) -> Option<Vec<Line>> {
    let size = old.len() + new.len();
    let d = distance(old, new, size, budget)?;
    let mut lines = Vec::with_capacity(size);
    emit(old, new, d, budget, &mut lines)?;
    Some(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budget::{Budget, WORK};

    // Independent dynamic-programming oracle for small inputs. Every
    // binary word of up to six tokens occurs once (omit the high bit).
    fn word(mut seed: u8) -> Vec<u8> {
        let mut out = vec![];
        while seed > 1 {
            out.push(seed & 1);
            seed >>= 1;
        }
        out
    }

    fn cost(old: &[u8], new: &[u8]) -> usize {
        let mut row: Vec<_> = (0..=new.len()).collect();
        for (i, a) in old.iter().enumerate() {
            let mut diagonal = row[0];
            row[0] = i + 1;
            for (j, b) in new.iter().enumerate() {
                let next = if a == b {
                    diagonal
                } else {
                    1 + row[j].min(row[j + 1])
                };
                diagonal = std::mem::replace(&mut row[j + 1], next);
            }
        }
        row[new.len()]
    }

    #[test]
    fn every_small_script_has_minimum_cost_and_reconstructs_both_inputs() {
        for old in (1..128).map(word) {
            for new in (1..128).map(word) {
                let budget = &Budget::new(WORK, &|| false);
                let ops =
                    script(&old, &new, budget).unwrap_or_else(|| panic!("{old:?} -> {new:?}"));
                let (mut i, mut j, mut d) = (0, 0, 0);
                for line in ops {
                    match line {
                        Line::Keep => {
                            assert_eq!(old[i], new[j]);
                            i += 1;
                            j += 1;
                        }
                        Line::Delete => {
                            i += 1;
                            d += 1;
                        }
                        Line::Insert => {
                            j += 1;
                            d += 1;
                        }
                    }
                }
                assert_eq!(
                    (i, j, d),
                    (old.len(), new.len(), cost(&old, &new)),
                    "{old:?} -> {new:?}"
                );
                if d > 0 {
                    assert_eq!(distance(&old, &new, d - 1, budget), None);
                }
            }
        }
    }

    #[test]
    fn respects_work_limits_and_narrow_inputs() {
        assert_eq!(script(&[1, 2], &[2, 1], &Budget::new(0, &|| false)), None);
        let budget = &Budget::new(WORK, &|| false);
        let mut long = vec![0; 100_000];
        long.push(1);
        let path = script(&[1, 2], &long, budget).unwrap();
        assert_eq!(path.len(), 100_002);
        assert!(path.starts_with(&[Line::Insert; 8]));
        assert!(path.ends_with(&[Line::Keep, Line::Delete]));
    }
}
