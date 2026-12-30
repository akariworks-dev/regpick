use regpick_policy::{MatchCount, SearchBudget, alignment_cut, deletion_costs, longest_length};
use std::cell::Cell;

struct Unlimited;

impl SearchBudget for Unlimited {
    fn charge(&self, _: usize) -> bool {
        true
    }
}

// Independent quadratic LCS recurrence, retaining every column in the
// last row. No edit bands, greedy matching or monotonicity assumptions.
fn lengths(a: &[u32], b: &[u32]) -> Vec<usize> {
    let mut row = vec![0; b.len() + 1];
    for x in a {
        let mut next = vec![0];
        for (j, y) in b.iter().enumerate() {
            next.push(if x == y {
                row[j] + 1
            } else {
                row[j + 1].max(next[j])
            });
        }
        row = next;
    }
    row
}

fn words() -> Vec<Vec<u32>> {
    (1_u32..64)
        .map(|id| (0..id.ilog2()).map(|i| (id >> i) & 1).collect())
        .collect()
}

#[test]
fn every_column_matches_full_prefix_and_suffix_lcs() {
    let words = words();
    for a in &words {
        for b in &words {
            for back in [false, true] {
                let mut x = a.clone();
                let mut y = b.clone();
                if back {
                    x.reverse();
                    y.reverse();
                }
                let row = lengths(&x, &y);
                for r in 0..=5 {
                    for s in 0..=5 {
                        let found = deletion_costs(a, b, r, s, back, &Unlimited).unwrap();
                        let mut expected = vec![r + 1; r + s + 1];
                        for (column, &matched) in row.iter().enumerate() {
                            let drops = a.len() - matched;
                            let additions = column - matched;
                            if drops <= r && additions <= s {
                                expected[r - drops + additions] = drops;
                            }
                        }
                        assert_eq!(
                            found, expected,
                            "a={a:?}, b={b:?}, r={r}, s={s}, back={back}"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn expiration_never_exposes_a_partial_row() {
    struct TwoRows(Cell<u32>);
    impl SearchBudget for TwoRows {
        fn charge(&self, _: usize) -> bool {
            let seen = self.0.get();
            self.0.set(seen + 1);
            seen < 2
        }
    }
    let budget = TwoRows(Cell::new(0));
    assert_eq!(
        deletion_costs(&[0, 1, 2], &[1, 0, 2], 2, 1, false, &budget),
        None
    );
    assert_eq!(budget.0.get(), 3);
    assert_eq!(
        deletion_costs(&[], &[], usize::MAX, 0, true, &Unlimited),
        None
    );
}

#[test]
fn cuts_select_both_extremes_and_reject_wrong_match_counts() {
    let words = words();
    for a in &words {
        for b in &words {
            let (left, right) = a.split_at(a.len() / 2);
            let mut backwards = right.to_owned();
            backwards.reverse();
            let mut other = b.clone();
            other.reverse();
            let prefix = lengths(left, b);
            let suffix = lengths(&backwards, &other);
            let longest = lengths(a, b)[b.len()];
            let columns: Vec<_> = (0..=b.len())
                .filter(|&j| prefix[j] + suffix[b.len() - j] == longest)
                .collect();
            for early in [false, true] {
                let col = if early {
                    *columns.last().unwrap()
                } else {
                    columns[0]
                };
                for n in 0..=a.len().min(b.len()) + 1 {
                    let expected = (n == longest).then_some((col, prefix[col]));
                    assert_eq!(
                        alignment_cut(a, b, n, early, &Unlimited),
                        expected,
                        "a={a:?}, b={b:?}, count={n}, early={early}"
                    );
                }
            }
        }
    }
}

#[test]
fn exact_distance_includes_the_last_admissible_diagonal() {
    let words = words();
    for a in &words {
        for b in &words {
            let count = lengths(a, b)[b.len()];
            let distance = a.len() + b.len() - 2 * count;
            for limit in 0..=a.len() + b.len() + 1 {
                let found = longest_length(a, b, limit, &Unlimited);
                let expected = if limit >= distance {
                    MatchCount::Found(count)
                } else {
                    MatchCount::OverLimit
                };
                assert_eq!(found, expected, "a={a:?}, b={b:?}, limit={limit}");
            }
        }
    }

    struct Stopped;
    impl SearchBudget for Stopped {
        fn charge(&self, _: usize) -> bool {
            false
        }
    }
    assert_eq!(longest_length(&[1], &[1], 0, &Stopped), MatchCount::Expired);
    assert_eq!(
        longest_length(&[1], &[1], usize::MAX, &Unlimited),
        MatchCount::Found(1)
    );
}
