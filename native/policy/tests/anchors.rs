use regpick_policy::{anchored_edits, apply_edits, subsequence};

#[test]
fn one_sided_changes_have_earliest_and_latest_embeddings_or_neither() {
    let a = [1, 2, 1];
    let b = [1, 1, 2, 1, 2, 1];
    assert_eq!(subsequence(&a, &b, false).unwrap(), [0, 2, 3]);
    assert_eq!(subsequence(&a, &b, true).unwrap(), [3, 4, 5]);
    for last in [true, false] {
        assert!(subsequence(&[1, 2, 2, 2], &b, last).is_none());
        assert!(subsequence(&b, &a, last).is_none());
        assert!(subsequence(&a, &[], last).is_none());
        assert!(subsequence(&[], &b, last).unwrap().is_empty());
    }
}

#[test]
fn rejects_partial_invalid_and_non_monotone_matches_on_either_side() {
    let a = [1, 2, 2, 3];
    let b = [0, 1, 2, 3];
    let path = [(0, 1), (1, 2), (3, 3)];
    assert!(anchored_edits(&a, &b, &path, &path[..2]).is_none());
    for bad in [
        [(0, 0), (1, 2), (3, 3)],
        [(0, 1), (1, 2), (2, 2)],
        [(0, 1), (1, 2), (1, 2)],
        [(0, 1), (2, 2), (usize::MAX, 3)],
        [(0, 1), (2, 2), (3, 4)],
        [(0, 1), (3, 3), (1, 2)],
    ] {
        assert!(anchored_edits(&a, &b, &path, &bad).is_none());
        assert!(anchored_edits(&a, &b, &bad, &path).is_none());
    }
}

#[test]
fn emits_the_exact_gaps_and_marks_only_the_ambiguous_region() {
    let a = [1, 2, 2, 3, 4];
    let b = [0, 1, 2, 3];
    let edits =
        anchored_edits(&a, &b, &[(0, 1), (1, 2), (3, 3)], &[(0, 1), (2, 2), (3, 3)]).unwrap();
    let ranges: Vec<_> = edits
        .iter()
        .map(|e| (e.range.start, e.range.end, e.range.uncertain))
        .collect();
    assert_eq!(ranges, [(0, 0, false), (1, 3, true), (4, 5, false)]);
    assert_eq!(apply_edits(&a, &edits, &[]).unwrap(), b);
    assert_eq!(apply_edits(&a, &[], &edits).unwrap(), b);
    for other in [&[][..], &a[..], &b[..]] {
        let all = anchored_edits(&a, other, &[], &[]).unwrap();
        assert_eq!(apply_edits(&a, &all, &[]).unwrap(), other);
    }
}

#[test]
fn positional_edits_must_fit_the_budget_and_preserve_distinct_lines() {
    use regpick_policy::positional_edits;
    let base = [1, 2, 3, 4];
    let other = [3, 2, 4, 1];
    let edits = positional_edits(&base, &other, 3).unwrap();
    assert_eq!(edits.len(), 3);
    assert_eq!(apply_edits(&base, &edits, &[]).unwrap(), other);
    assert_eq!(apply_edits(&base, &[], &edits).unwrap(), other);
    assert!(positional_edits(&base, &other, 2).is_none());
    assert!(positional_edits(&base, &other[1..], usize::MAX).is_none());
    assert!(positional_edits(&base, &base, 0).unwrap().is_empty());
}
