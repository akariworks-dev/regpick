use super::*;
use crate::paths::JOURNAL;
use std::fs;

fn write(root: &Path, path: &str, old: Option<&str>, new: &str) -> Target {
    Target {
        path: path.into(),
        resolved: root.join(path),
        before: old.map(digest),
        mutation: Mutation::Write(new.into()),
        resource: "file",
    }
}

const ORIGINAL: &str = "{\r\n\t\"lockfileVersion\":5,\"components\":{},\"custom\":42\r\n}\r\n";
const NEW: &str = "{\"lockfileVersion\":5,\"components\":{},\"custom\":10}";

// Stop at each durable boundary. Drop the writer, acquire a new lock and
// exercise recovery from disk twice, including after lockfile publication.
#[test]
fn crash_recovery_is_idempotent() {
    for prior in [false, true] {
        for stop in 0..=6 {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let path = root.join(LOCKFILE);
            if prior {
                fs::write(&path, ORIGINAL).unwrap();
            }
            fs::write(root.join("replace"), "human").unwrap();
            let lock = begin(&root, false).unwrap();
            let targets = [
                write(&root, "replace", Some("human"), "new"),
                write(&root, "create", None, "added"),
            ];
            let state = State::default();
            let op = Transition {
                operation: Operation::Add,
                previous: prior.then(|| digest(ORIGINAL)),
                next: &state,
                targets: &targets,
                packages: &[],
            };
            let mut j = op.prepare(&lock, NEW.as_bytes()).unwrap();
            let mut revision = j.publish(&lock, None).unwrap();
            if stop > 0 {
                j.save(&lock, revision).unwrap();
            }
            if stop > 1 {
                fs::write(root.join("replace"), "new").unwrap();
            }
            if stop > 2 {
                fs::write(root.join("create"), "added").unwrap();
            }
            if stop > 3 {
                j.last_completed_step = Step::Files;
                revision = j.publish(&lock, Some(revision)).unwrap();
            }
            if stop > 4 {
                fs::write(&path, NEW).unwrap();
            }
            if stop > 5 {
                j.last_completed_step = Step::Lockfile;
                j.publish(&lock, Some(revision)).unwrap();
            }
            drop(lock);
            assert!(
                begin(&root, true).is_err(),
                "reviewed command must not recover"
            );
            for _ in 0..2 {
                let _session = begin(&root, false).unwrap();
                assert!(!root.join(JOURNAL).exists());
                assert_eq!(
                    fs::read_to_string(root.join("replace")).unwrap(),
                    if stop == 6 { "new" } else { "human" }
                );
                assert_eq!(root.join("create").exists(), stop == 6);
                assert_eq!(
                    fs::read_to_string(&path).ok().as_deref(),
                    if stop == 6 {
                        Some(NEW)
                    } else {
                        prior.then_some(ORIGINAL)
                    }
                );
            }
        }
    }
}

#[test]
fn later_edit_blocks_the_entire_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let lock = begin(&root, false).unwrap();
    let targets = [
        write(&root, "one", None, "alpha"),
        write(&root, "two", None, "beta"),
    ];
    let state = State::default();
    let op = Transition {
        operation: Operation::Add,
        previous: None,
        next: &state,
        targets: &targets,
        packages: &[],
    };
    let j = op.prepare(&lock, NEW.as_bytes()).unwrap();
    j.publish(&lock, None).unwrap();
    drop(lock);
    fs::write(root.join("one"), "alpha").unwrap();
    fs::write(root.join("two"), "human edit").unwrap();
    assert!(begin(&root, false).is_err());
    assert_eq!(fs::read_to_string(root.join("one")).unwrap(), "alpha");
    assert_eq!(fs::read_to_string(root.join("two")).unwrap(), "human edit");
    assert!(root.join(JOURNAL).exists());
    fs::write(root.join("two"), "beta").unwrap();
    begin(&root, false).unwrap();
    assert!(!root.join("one").exists());
    assert!(!root.join("two").exists());
}

#[test]
fn commit_rejects_stale_bytes_before_opening_a_journal() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let lock = begin(&root, false).unwrap();
    let targets = [
        write(&root, "one", None, "alpha"),
        write(&root, "two", Some("before"), "beta"),
    ];
    let state = State::default();
    let op = Transition {
        operation: Operation::Add,
        previous: None,
        next: &state,
        targets: &targets,
        packages: &[],
    };
    fs::write(root.join("two"), "edited").unwrap();
    assert!(op.commit(&lock).is_err());
    assert!(!root.join("one").exists());
    assert!(!root.join(JOURNAL).exists());
    fs::write(root.join("two"), "before").unwrap();
    op.commit(&lock).unwrap();
    assert_eq!(fs::read_to_string(root.join("two")).unwrap(), "beta");
    assert!(root.join(LOCKFILE).exists());
    assert!(!root.join(JOURNAL).exists());
}
