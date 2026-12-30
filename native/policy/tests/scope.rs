use regpick_policy::scope::{ScopeRow, select_scope};

fn row(end: usize, requested: bool, skipped: bool) -> ScopeRow {
    ScopeRow {
        end,
        requested,
        skipped,
    }
}

#[test]
fn every_small_dag_and_every_choice_matches_exhaustive_set_selection() {
    // Enumerate all safe subsets directly. The union of their requested
    // roots must survive. Intersect all solutions supporting that union.
    for n in 0..=4usize {
        let subsets = 1usize << n;
        for mask in 0..(1usize << (n * n.saturating_sub(1) / 2)) {
            let mut rows = vec![];
            let mut edges = vec![];
            let mut bit = 1usize;
            for i in 0..n {
                for j in 0..i {
                    if mask & bit != 0 {
                        edges.push(j);
                    }
                    bit <<= 1;
                }
                rows.push(row(edges.len(), false, false));
            }
            for skipped in 0..subsets {
                let feasible = (0..subsets)
                    .filter(|s| {
                        if s & skipped != 0 {
                            return false;
                        }
                        let mut first = 0;
                        rows.iter().enumerate().all(|(i, r)| {
                            let region = &edges[first..r.end];
                            first = r.end;
                            s & (1 << i) == 0 || region.iter().all(|&d| s & (1 << d) != 0)
                        })
                    })
                    .collect::<Vec<usize>>();
                for requests in 0..subsets {
                    for (i, node) in rows.iter_mut().enumerate() {
                        node.requested = requests & (1 << i) != 0;
                        node.skipped = skipped & (1 << i) != 0;
                    }
                    let roots = feasible.iter().fold(0, |all, s| all | s) & requests;
                    let want = feasible
                        .iter()
                        .filter(|&&s| s & roots == roots)
                        .fold(subsets - 1, |common, s| common & s);
                    let actual = select_scope(&rows, &edges).unwrap();
                    assert_eq!(actual.len(), n);
                    for (i, keep) in actual.into_iter().enumerate() {
                        assert_eq!(keep, want & (1 << i) != 0, "{rows:?} {edges:?} {i}");
                    }
                }
            }
        }
    }
}

#[test]
fn malformed_offsets_and_out_of_order_dependencies_abort_even_in_unselected_rows() {
    let plain = |end| row(end, false, false);
    assert!(select_scope(&[], &[1]).is_none());
    assert!(select_scope(&[plain(0), plain(0)], &[0]).is_none());
    assert!(select_scope(&[plain(0), plain(1)], &[]).is_none());
    assert!(select_scope(&[plain(0), plain(1), plain(0)], &[0]).is_none());
    for forward in [1, 2, usize::MAX] {
        assert!(select_scope(&[plain(0), row(1, false, true), plain(1)], &[forward]).is_none());
    }
}

#[test]
fn deep_chains_do_not_use_the_call_stack_and_repeated_dependencies_keep_one_provider() {
    let n = 100_000;
    let mut rows = vec![row(0, false, false)];
    let mut edges = vec![];
    for i in 1..n {
        edges.extend([i - 1, i - 1]);
        rows.push(row(edges.len(), i == n - 1, false));
    }
    assert_eq!(select_scope(&rows, &edges), Some(vec![true; n]));
    rows[n / 2].skipped = true;
    assert_eq!(select_scope(&rows, &edges), Some(vec![false; n]));
    rows[0].requested = true;
    let mut expected = vec![false; n];
    expected[0] = true;
    assert_eq!(select_scope(&rows, &edges), Some(expected));
}
