use regpick_policy::{Action, Base, Removal, Status, classify, remove_file, same, status};

#[test]
fn tracking_requires_a_verified_batch_in_every_order() {
    use regpick_policy::{Tracking::*, track_batch};
    let items = [AlreadyTracked, Record, NoFiles, PathsChanged, Unverified];
    for a in items {
        for b in items {
            for c in items {
                let batch = [a, b, c];
                let outcome = batch.into_iter().fold(AlreadyTracked, track_batch);
                let blocked = batch
                    .into_iter()
                    .find(|i| !matches!(i, AlreadyTracked | Record));
                let expected = blocked.unwrap_or(if batch.contains(&Record) {
                    Record
                } else {
                    AlreadyTracked
                });
                assert_eq!(outcome, expected, "{batch:?}");
            }
        }
    }
}

#[test]
fn equality_checks_every_byte() {
    let a = [0; 32];
    assert!(same(&a, &a));
    for i in 0..32 {
        let mut b = a;
        b[i] = 1;
        assert!(!same(&a, &b));
        assert_eq!(status(Some(a), Some(b)), Status::Modified);
    }
}

#[test]
fn changed_local_files_require_a_choice_even_on_add() {
    let original = [0; 32];
    let local = [1; 32];
    let upstream = [2; 32];
    for add in [false, true] {
        for base in [
            Base::Untracked,
            Base::Tracked(None),
            Base::Tracked(Some(original)),
        ] {
            assert_eq!(
                classify(base, Some(local), upstream, add, false),
                Action::Conflict
            );
            assert_eq!(
                classify(base, Some(local), upstream, add, true),
                Action::Replace
            );
        }
        let base = Base::Tracked(Some(original));
        assert_eq!(classify(base, None, original, add, false), Action::Preserve);
        assert_eq!(
            classify(base, Some(upstream), upstream, add, false),
            Action::Sync
        );
        assert_eq!(
            classify(Base::Untracked, Some(upstream), upstream, add, false),
            Action::Conflict
        );
    }
}

#[test]
fn only_the_last_owner_can_delete_a_clean_file() {
    let expected = Some([42; 32]);
    for previous in 0..=2 {
        for remaining in 0..=2 {
            for selected in [true, false] {
                for current in [None, Some([17; 32]), expected] {
                    let result = remove_file(previous, remaining, selected, expected, current);
                    assert_eq!(
                        result == Removal::Delete,
                        previous == 1 && remaining == 0 && selected && current == expected
                    );
                }
            }
        }
    }
    assert_eq!(remove_file(1, 0, true, None, None), Removal::Missing);
    assert_eq!(
        remove_file(1, 0, true, None, expected),
        Removal::KeepUnknown
    );
}
