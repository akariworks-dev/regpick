//! Independent, quadratic oracle. Enumerate *all* pairs that can
//! participate in a longest common subsequence using a full prefix and
//! suffix table. Never use the production edit distance or frontier here.
use super::*;
use std::time::Duration;

#[derive(Clone, Copy)]
enum Placement {
    Deleted,
    Uncertain,
    At(usize),
}

fn anchors(other: Lines<'_>, matches: Vec<Placement>) -> Vec<Edit<'_>> {
    let mut edits = vec![];
    let (mut start, mut next, mut uncertain) = (0, 0, false);
    for (i, column) in matches
        .into_iter()
        .chain([Placement::At(other.len())])
        .enumerate()
    {
        match column {
            Placement::Uncertain => uncertain = true,
            Placement::Deleted => {}
            Placement::At(j) => {
                if i != start || j != next {
                    edits.push(Edit::new(start, i, &other[next..j], uncertain));
                }
                start = i + 1;
                next = j + 1;
                uncertain = false;
            }
        }
    }
    edits
}

fn lcs(a: &[u32], b: &[u32]) -> Vec<Vec<usize>> {
    let mut table = vec![vec![0; b.len() + 1]; a.len() + 1];
    for (i, u) in a.iter().enumerate() {
        for (j, v) in b.iter().enumerate() {
            table[i + 1][j + 1] = if u == v {
                table[i][j] + 1
            } else {
                table[i][j + 1].max(table[i + 1][j])
            };
        }
    }
    table
}

fn compare(a: &[u32], b: &[u32]) {
    let reverse = |s: &[u32]| s.iter().rev().copied().collect::<Vec<_>>();
    let prefix = lcs(a, b);
    let suffix = lcs(&reverse(a), &reverse(b));
    let longest = prefix[a.len()][b.len()];
    let mut ranks = vec![Vec::new(); longest];
    for (i, u) in a.iter().enumerate() {
        for (j, v) in b.iter().enumerate() {
            let k = prefix[i][j];
            if u == v && k + 1 + suffix[a.len() - 1 - i][b.len() - 1 - j] == longest {
                ranks[k].push((i, j));
            }
        }
    }

    let deadline = Instant::now() + Duration::from_secs(5);
    let extreme = |early| {
        regpick_policy::extreme_alignment(a, b, longest, early, &Deadline(deadline)).unwrap()
    };
    let early = extreme(true);
    let late = extreme(false);
    let mut expected = vec![Placement::Deleted; a.len()];
    for (rank, choices) in ranks.into_iter().enumerate() {
        // Check the actual extremal alignments, including inside a gap
        // where several different paths would emit an identical edit.
        let rows = choices.iter().map(|&(i, _)| i);
        let columns = choices.iter().map(|&(_, j)| j);
        assert_eq!(
            early[rank],
            (rows.clone().min().unwrap(), columns.clone().max().unwrap())
        );
        assert_eq!(late[rank], (rows.max().unwrap(), columns.min().unwrap()));
        if let [(i, j)] = choices[..] {
            expected[i] = Placement::At(j);
        } else {
            assert!(choices.len() > 1);
            for (i, _) in choices {
                expected[i] = Placement::Uncertain;
            }
        }
    }
    let result = regpick_policy::stable_edits(a, b, longest, &Deadline(deadline)).unwrap();
    // An ambiguous gap needs only one mark, compare the emitted ranges.
    let edits = |changes: Vec<Edit<'_>>| {
        changes
            .into_iter()
            .map(|edit| (edit.range, edit.replacement.to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        edits(result),
        edits(anchors(b, expected)),
        "base={a:?}, other={b:?}"
    );
}

#[test]
fn matches_every_optimal_alignment_on_small_repetitive_inputs() {
    let words: Vec<Vec<_>> = (1_u32..128)
        .map(|id| (0..id.ilog2()).map(|i| (id >> i) & 1).collect())
        .collect();
    for a in &words {
        for b in &words {
            compare(a, b);
        }
    }
}

#[test]
fn matches_skewed_and_mixed_edit_bands() {
    let mut state = 42_u32;
    let mut word = |n, distinct| {
        (0..n)
            .map(|_| {
                state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                (state >> 8) % distinct
            })
            .collect::<Vec<u32>>()
    };
    for distinct in [1, 2, 4, 17, 1000] {
        for n in 1..=64 {
            let a = word(n, distinct);
            let b = word(73 - n, distinct);
            compare(&a, &b);
            compare(&b, &a);
        }
    }
    assert!(regpick_policy::stable_edits(&[1, 2], &[2, 1], 1, &Deadline(Instant::now())).is_none());
}
