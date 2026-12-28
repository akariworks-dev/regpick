use regpick_policy::{MemberAction as A, MemberFacts, decide_member, resolve_member};

fn unchanged() -> MemberFacts {
    MemberFacts {
        previous: 2,
        proposed: 2,
        was_managed: true,
        owner_added: false,
        same_requirement: true,
        present: true,
        matches_old: true,
        raw_unchanged: true,
        matches_new: true,
    }
}

#[test]
fn the_last_owner_releases_project_edits_and_borrowed_values() {
    let last = MemberFacts {
        proposed: 0,
        ..unchanged()
    };
    assert_eq!(decide_member(last).action, A::Delete);
    assert_eq!(
        decide_member(MemberFacts {
            proposed: 1,
            ..last
        })
        .action,
        A::Release
    );
    assert_eq!(
        decide_member(MemberFacts {
            raw_unchanged: false,
            ..last
        })
        .action,
        A::KeepModified
    );
    let borrowed = decide_member(MemberFacts {
        previous: 0,
        ..unchanged()
    });
    assert_eq!(borrowed.action, A::KeepExisting);
    assert!(!borrowed.managed);
    assert_eq!(
        decide_member(MemberFacts {
            was_managed: borrowed.managed,
            ..last
        })
        .action,
        A::KeepExisting
    );
}

#[test]
fn local_decision_survives_a_later_removal() {
    let incoming = MemberFacts {
        same_requirement: false,
        matches_new: false,
        raw_unchanged: false,
        ..unchanged()
    };
    assert_eq!(decide_member(incoming).action, A::Conflict);
    let local = resolve_member(false, true, false, false);
    assert_eq!(local.action, A::KeepModified);
    assert_eq!(
        decide_member(MemberFacts {
            was_managed: local.managed,
            proposed: 0,
            ..unchanged()
        })
        .action,
        A::KeepExisting
    );
    assert_eq!(resolve_member(true, true, true, false).action, A::Conflict);
    assert_eq!(resolve_member(true, false, false, true).action, A::Conflict);
}
