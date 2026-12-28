use regpick_policy::{SearchBudget, deletion_costs};
use std::cell::Cell;

struct Unlimited;

impl SearchBudget for Unlimited {
    fn expired(&self) -> bool {
        false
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

#[test]
fn every_column_matches_full_prefix_and_suffix_lcs() {
    let words: Vec<Vec<_>> = (1_u32..64)
        .map(|id| (0..id.ilog2()).map(|i| (id >> i) & 1).collect())
        .collect();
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
        fn expired(&self) -> bool {
            let seen = self.0.get();
            self.0.set(seen + 1);
            seen == 2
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
