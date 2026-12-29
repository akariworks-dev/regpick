//! Intervene in actual write sessions, including an independently running
//! CLI. A failure at an unrelated boundary must never count as a refusal.
use crate::atomic;
use crate::error::Result;
use crate::hash::digest;
use crate::lock::ProjectLock;
use crate::paths::{JOURNAL, LOCKFILE, WRITER, canonical};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;

fn allowed<T>(result: Result<T>, reason: &str) -> bool {
    match result {
        Ok(_) => true,
        Err(error) => {
            assert!(error.message.contains(reason), "{error:?}");
            false
        }
    }
}

fn handoff(root: &Path) -> (bool, bool, bool) {
    let file = root.join("regpick.config.json");
    fs::write(&file, "{}").unwrap();
    let start = || {
        Command::new(std::env::var_os("REGPICK_NATIVE_BIN").unwrap())
            .args(["init", "--force", "--yes"])
            .current_dir(root)
            .output()
            .unwrap()
    };
    let lock = ProjectLock::acquire(root).unwrap();
    let first = start();
    let entered = first.status.success();
    if !entered {
        assert_eq!(first.status.code(), Some(1));
        assert!(
            String::from_utf8_lossy(&first.stderr).contains("Another regpick operation is active")
        );
        assert_eq!(fs::read(&file).unwrap(), b"{}");
    }
    lock.finish(Ok(())).unwrap();
    let second = start();
    assert!(second.status.success(), "{second:?}");
    let fresh = fs::read(&file).unwrap();
    let lock = ProjectLock::acquire(root).unwrap();
    let stale = allowed(
        atomic::publish(&file, b"stale", Some(digest("{}")), None, || lock.idle()),
        "Target changed",
    );
    lock.finish(Ok(())).unwrap();
    if !stale {
        assert_eq!(fs::read(&file).unwrap(), fresh);
    }
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    (entered, fresh != b"{}", stale)
}

pub(super) fn observe() -> Value {
    let temp = tempfile::tempdir().unwrap();
    let root = canonical(temp.path()).unwrap();
    let (peer_entered, peer_wrote, stale_after_peer) = handoff(&root);
    let lock = ProjectLock::acquire(&root).unwrap();
    let contend = || {
        allowed(
            ProjectLock::acquire(&root),
            "Another regpick operation is active",
        )
    };
    let contended = contend();
    let idle = allowed(lock.idle(), "pending operation");
    fs::write(root.join(JOURNAL), "pending").unwrap();
    let pending = allowed(lock.idle(), "pending operation");
    fs::rename(root.join(JOURNAL), root.join("aside")).unwrap();

    let state = root.join(LOCKFILE);
    let original = r#"{"lockfileVersion":5,"components":{}}"#;
    let check = || {
        allowed(
            atomic::require_hash(&state, Some(digest(original)), "lockfile changed"),
            "lockfile changed",
        )
    };
    fs::write(&state, original).unwrap();
    let unchanged = check();
    fs::write(&state, format!("{original}\n")).unwrap();
    let revised = check();

    let target = root.join("target.ts");
    let publish = |old: &str, reason| {
        allowed(
            atomic::publish(&target, b"new", Some(digest(old)), None, || lock.idle()),
            reason,
        )
    };
    fs::write(&target, "old").unwrap();
    let fresh = publish("old", "Target changed");
    assert_eq!(fs::read(&target).unwrap(), b"new");
    fs::write(&target, "user").unwrap();
    let stale = publish("old", "Target changed");
    let dir = root.join(WRITER);
    let marker = fs::read_dir(&dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .file_name();
    fs::rename(dir.join(&marker), dir.join("other")).unwrap();
    let marker_lost = publish("user", "verify the project lock");
    fs::rename(&dir, root.join("displaced")).unwrap();
    let missing = publish("user", "verify the project lock");
    let vacant = contend();
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join(&marker), "copy").unwrap();
    let replaced = publish("user", "verify the project lock");
    drop(lock);
    assert_eq!(fs::read(dir.join(marker)).unwrap(), b"copy");
    assert_eq!(fs::read(target).unwrap(), b"user");
    json!({
        "peerEntered":peer_entered, "peerWrote":peer_wrote, "staleAfterPeer":stale_after_peer,
        "contended":contended, "idle":idle, "pending":pending, "unchanged":unchanged,
        "revised":revised, "fresh":fresh, "stale":stale, "markerLost":marker_lost,
        "missing":missing, "vacant":vacant, "replaced":replaced,
    })
}
