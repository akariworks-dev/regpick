//! Simulate failures at sync, publication and directory sync without
//! relying on host permissions, storage quotas or racing a live writer.
use super::{JOURNAL, LOCKFILE, WRITER, execute, fixture};
use std::fs;
use std::path::Path;

fn backups(tmp: &Path) -> usize {
    fs::read_dir(tmp)
        .unwrap()
        .filter(|e| {
            let path = e.as_ref().unwrap().path();
            if path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("regpick-")
            {
                assert!(
                    path.extension().is_some_and(|ext| ext == "bak"),
                    "unpublished backup: {path:?}"
                );
                true
            } else {
                false
            }
        })
        .count()
}

fn no_staged_files(root: &Path) {
    for entry in fs::read_dir(root).unwrap() {
        let name = entry.unwrap().file_name();
        assert!(
            !name.to_string_lossy().ends_with(".tmp"),
            "left staged file: {name:?}"
        );
    }
    assert!(!root.join(WRITER).exists());
}

fn restored(root: &Path, previous: &str) {
    no_staged_files(root);
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert_eq!(
        fs::read_to_string(root.join("replace.ts")).unwrap(),
        "human"
    );
    assert!(!root.join("create.ts").exists());
    assert!(!root.join(JOURNAL).exists());
    assert_eq!(backups(root.parent().unwrap()), 0);
}

pub(super) fn failed_publications(npm: bool) {
    for fault in ["storageFull", "denyPublication", "directoryFull"] {
        let visible = fault == "directoryFull";
        for target in [JOURNAL, "backup", "replace.ts", "create.ts", LOCKFILE] {
            // The backup directory is synced once, after the entire batch.
            if visible && target == "backup" {
                continue;
            }
            let dir = tempfile::tempdir().unwrap();
            let tmp = crate::paths::canonical(dir.path()).unwrap();
            let (root, previous) = fixture(&tmp, false);
            execute(&root, &format!("{fault}@{target}"), "add", false);
            no_staged_files(&root);
            assert_eq!(
                backups(&tmp),
                if matches!(target, JOURNAL | "backup") {
                    0
                } else {
                    2
                }
            );
            assert_eq!(root.join(JOURNAL).exists(), target != JOURNAL || visible);
            let replaced =
                matches!(target, "create.ts" | LOCKFILE) || (visible && target == "replace.ts");
            assert_eq!(
                fs::read_to_string(root.join("replace.ts")).unwrap(),
                if replaced { "registry" } else { "human" }
            );
            assert_eq!(
                root.join("create.ts").exists(),
                target == LOCKFILE || (visible && target == "create.ts")
            );
            assert_eq!(
                fs::read_to_string(root.join(LOCKFILE)).unwrap() != previous,
                visible && target == LOCKFILE
            );
            execute(&root, "finish", "recover", npm);
            restored(&root, &previous);
        }
    }
}

#[test]
fn failed_restore_keeps_both_backups_and_the_journal_for_a_retry() {
    for fault in ["storageFull", "denyPublication", "directoryFull"] {
        for target in ["replace.ts", LOCKFILE] {
            let dir = tempfile::tempdir().unwrap();
            let tmp = crate::paths::canonical(dir.path()).unwrap();
            let (root, previous) = fixture(&tmp, false);
            execute(&root, LOCKFILE, "add", false);
            let pending = fs::read(root.join(JOURNAL)).unwrap();
            execute(&root, &format!("{fault}@{target}"), "recover", false);
            no_staged_files(&root);
            assert_eq!(fs::read(root.join(JOURNAL)).unwrap(), pending);
            assert_eq!(backups(&tmp), 2);
            execute(&root, "finish", "recover", false);
            restored(&root, &previous);
        }
    }
}
