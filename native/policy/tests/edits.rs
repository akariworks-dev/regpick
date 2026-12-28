use regpick_policy::{Edit, apply_edits, consensus};

#[test]
fn emits_gaps_and_keeps_each_shared_edit_once() {
    let base = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let left = [
        Edit::new(0, 0, &[10], false),
        Edit::new(3, 4, &[40], false),
        Edit::new(7, 8, &[], false),
    ];
    let right = [
        Edit::new(1, 2, &[20, 21], false),
        Edit::new(3, 4, &[40], false),
        Edit::new(4, 5, &[50], false),
    ];
    let expected = vec![10, 1, 20, 21, 3, 40, 50, 6, 7, 9];
    assert_eq!(apply_edits(&base, &left, &right), Some(expected.clone()));
    assert_eq!(apply_edits(&base, &right, &left), Some(expected));
    assert_eq!(apply_edits(&base, &[], &[]).unwrap(), base);
    assert_eq!(apply_edits(&[], &left[..1], &left[..1]), Some(vec![10]));
}

#[test]
fn late_overlap_or_invalid_metadata_rejects_the_whole_composition() {
    let base = [1, 2, 3, 4, 5, 6];
    let left = [Edit::new(1, 2, &[99], false), Edit::new(4, 5, &[8], false)];
    let mut bad = Edit::new(5, 6, &[7], false);
    bad.range.lines = 0;
    for edit in [
        Edit::new(4, 5, &[9], false),
        Edit::new(4, 5, &[8], true),
        Edit::new(4, 4, &[9], false),
        Edit::new(5, 6, &[], false),
        Edit::new(6, 5, &[], false),
        Edit::new(7, 7, &[], false),
        Edit::new(usize::MAX, usize::MAX, &[], false),
        bad,
    ] {
        assert_eq!(apply_edits(&base, &left, &[edit]), None);
        assert_eq!(apply_edits(&base, &[edit], &left), None);
    }
}

#[test]
fn every_pair_of_in_place_changes_obeys_single_ownership_per_line() {
    let base = [0, 1, 2, 3, 4, 5];
    const LOCAL: [u32; 6] = [10, 11, 12, 13, 14, 15];
    const REMOTE: [u32; 6] = [20, 21, 22, 23, 24, 25];
    let script = |mask: usize, values: &'static [u32]| {
        (0..values.len())
            .filter(|i| mask & (1 << i) != 0)
            .map(|i| Edit::new(i, i + 1, &values[i..=i], false))
            .collect::<Vec<_>>()
    };
    for l in 0..(1 << base.len()) {
        for r in 0..(1 << base.len()) {
            let expected = (l & r == 0).then(|| {
                (0..base.len())
                    .map(|i| {
                        if l & (1 << i) != 0 {
                            LOCAL[i]
                        } else if r & (1 << i) != 0 {
                            REMOTE[i]
                        } else {
                            base[i]
                        }
                    })
                    .collect::<Vec<_>>()
            });
            let left = script(l, &LOCAL);
            let right = script(r, &REMOTE);
            assert_eq!(apply_edits(&base, &left, &right), expected);
        }
    }
}

#[test]
fn all_pairs_must_produce_the_same_text() {
    let base = [1, 2, 3];
    let left = [
        vec![Edit::new(0, 1, &[10], false)],
        vec![Edit::new(0, 1, &[10], false), Edit::new(1, 2, &[2], false)],
    ];
    let right = [
        vec![Edit::new(2, 3, &[30], false)],
        vec![Edit::new(1, 2, &[2], false), Edit::new(2, 3, &[30], false)],
    ];
    assert!(consensus(&base, &[], &right).is_none());
    assert!(consensus(&base, &left, &[]).is_none());
    assert_eq!(consensus(&base, &left, &right), Some(vec![10, 2, 30]));

    // Each of the first three pairs succeeds. Only the two large
    // replacements overlap. A majority of successful pairs is unsafe.
    let left = [left[0].clone(), vec![Edit::new(0, 2, &[10, 2], false)]];
    let right = [right[0].clone(), vec![Edit::new(1, 3, &[2, 30], false)]];
    assert_eq!(consensus(&base, &left[..1], &right), Some(vec![10, 2, 30]));
    assert_eq!(consensus(&base, &left, &right[..1]), Some(vec![10, 2, 30]));
    assert_eq!(consensus(&base, &left, &right), None);

    // Every pairing is valid in isolation, but the results disagree.
    let different = [right[0].clone(), vec![Edit::new(2, 3, &[31], false)]];
    assert_eq!(consensus(&base, &left, &different), None);
    assert_eq!(consensus(&base, &different, &left), None);
}
