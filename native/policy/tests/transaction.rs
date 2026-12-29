use regpick_policy::{LockUndo, Recovery, Restore, Step, next, recover, restore};

#[test]
fn only_an_exact_plan_and_sufficient_grant_allow_a_write() {
    use regpick_policy::{WriteAction, WriteConsent, reviewed_write};

    let id = [1; 32];
    let files = Some(WriteConsent::ProjectOnly);
    let all = Some(WriteConsent::ProjectAndPackages);
    for needs_manager in [false, true] {
        for grant in [None, files, all] {
            for other in [None, Some([2; 32])] {
                assert_eq!(
                    reviewed_write(id, other, grant, needs_manager),
                    WriteAction::Stale
                );
            }
        }
        let check = |grant| reviewed_write(id, Some(id), grant, needs_manager);
        assert_eq!(check(None), WriteAction::Denied);
        if needs_manager {
            assert_eq!(check(files), WriteAction::Denied);
            assert_eq!(check(all), WriteAction::WithPackages);
        } else {
            assert_eq!(check(files), WriteAction::ProjectOnly);
            assert_eq!(check(all), WriteAction::ProjectOnly);
        }
    }
}

#[test]
fn retry_after_lockfile_publication_has_one_exact_undo_action() {
    let published = [1; 32];
    let earlier = [2; 32];
    let edited = [3; 32];
    for install in [false, true] {
        for before in [None, Some(earlier), Some(published)] {
            let at = |step, observed| recover(step, install, before, published, observed);
            for marker in [Step::Journal, Step::Files] {
                assert_eq!(at(marker, before), Recovery::Rollback(LockUndo::Keep));
                assert_eq!(at(marker, Some(edited)), Recovery::Stop);
            }
            if before != Some(published) {
                assert_eq!(at(Step::Journal, Some(published)), Recovery::Stop);
            }
            let undo = match before {
                None => LockUndo::Remove,
                Some(old) if old == published => LockUndo::Keep,
                Some(_) => LockUndo::Replace,
            };
            assert_eq!(at(Step::Files, Some(published)), Recovery::Rollback(undo));
            assert_eq!(
                at(Step::Lockfile, Some(published)),
                if install {
                    Recovery::WarnPackages
                } else {
                    Recovery::Cleanup
                }
            );
            assert_eq!(
                at(Step::Packages, Some(published)),
                if install {
                    Recovery::Cleanup
                } else {
                    Recovery::Stop
                }
            );
            for marker in [Step::Lockfile, Step::Packages] {
                for observed in [None, Some(earlier), Some(edited)] {
                    assert_eq!(at(marker, observed), Recovery::Stop);
                }
            }
        }
    }
}

#[test]
fn recovery_of_each_partial_file_set_survives_every_second_interruption() {
    let a = Some([1; 32]);
    let b = Some([2; 32]);
    let before = [a, a, None, b, None, b];
    let after = [b, None, b, b, a, a];
    for mask in 0..(1 << before.len()) {
        let interrupted: [_; 6] = std::array::from_fn(|i| {
            if mask & (1 << i) == 0 {
                before[i]
            } else {
                after[i]
            }
        });
        for stop in 0..=before.len() {
            let mut observed = interrupted;
            for end in [stop, before.len()] {
                for i in 0..end {
                    let action = restore(before[i], after[i], observed[i]);
                    if observed[i] == before[i] {
                        assert_eq!(action, Restore::AlreadyRestored);
                    }
                    match action {
                        Restore::AlreadyRestored => {}
                        Restore::RemoveCreated => observed[i] = None,
                        Restore::RestoreBytes => observed[i] = before[i],
                        Restore::Stop => panic!("a known version must be recoverable"),
                    }
                    assert_eq!(restore(before[i], after[i], Some([3; 32])), Restore::Stop);
                }
            }
            assert_eq!(observed, before);
        }
    }
}

#[test]
fn packages_only_run_after_commit_and_when_requested() {
    for install in [false, true] {
        let mut steps = vec![Step::Journal];
        while let Some(step) = next(*steps.last().unwrap(), install) {
            assert!(steps.len() < 4);
            steps.push(step);
        }
        let mut expected = vec![Step::Journal, Step::Files, Step::Lockfile];
        if install {
            expected.push(Step::Packages);
        }
        assert_eq!(steps, expected);
    }
}
