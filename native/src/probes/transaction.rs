use crate::error::Result;
use crate::interaction::{Interaction, Notice};
use crate::invocation::Invocation;
use crate::lock::ProjectLock;
use crate::paths::JOURNAL;
use crate::transaction::Journal;
use crate::transaction::Pending;
use regpick_policy::{LockUndo, Recovery, Step, next};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn marker(step: Step) -> &'static str {
    match step {
        Step::Journal => "write_journal",
        Step::Files => "commit_files",
        Step::Lockfile => "commit_lockfile",
        Step::Packages => "reconcile_deps",
    }
}

pub(super) fn phases() -> Value {
    // Abstract exact identity to two distinct byte digests. Replay independently
    // exercises backup bytes with both present and initially absent lockfiles.
    let before = [1; 32];
    let after = [2; 32];
    let mut table = json!({});
    for (name, install) in [("packages", true), ("project", false)] {
        for step in [Step::Journal, Step::Files, Step::Lockfile, Step::Packages] {
            let action = |digest| match regpick_policy::recover(
                step,
                install,
                Some(before),
                after,
                Some(digest),
            ) {
                Recovery::Stop => "stop",
                Recovery::Rollback(LockUndo::Keep) => "rollback_files",
                Recovery::Rollback(LockUndo::Replace) => "rollback_full",
                Recovery::Rollback(LockUndo::Remove) => panic!("a prior lockfile must survive"),
                Recovery::Cleanup => "cleanup_journal",
                Recovery::WarnPackages => "warn_deps_incomplete",
            };
            table[name][marker(step)] = json!({
                "next": next(step, install).map(marker),
                "before": action(before),
                "after": action(after),
            });
        }
    }
    table
}

#[derive(Debug)]
struct Recorder {
    journal: PathBuf,
    events: Mutex<Vec<&'static str>>,
}

impl Interaction for Recorder {
    fn notify(&self, notice: Notice<'_>) {
        let event = match notice {
            Notice::IncompletePackages => "incomplete",
            Notice::Recovered => {
                assert!(
                    !self.journal.try_exists().unwrap(),
                    "premature recovery notice"
                );
                "recovered"
            }
            _ => return,
        };
        self.events.lock().unwrap().push(event);
    }
}

/// Materialize real backup bytes for synthetic crash states using the
/// same journal decoder and save path as a transaction.
pub(super) fn backups(root: PathBuf) -> Result<Value> {
    let lock = ProjectLock::acquire(&root)?;
    let result = (|| {
        let bytes = std::fs::read(root.join(JOURNAL))?;
        let journal = Journal::decode(&root, &bytes)?;
        journal.save(&lock, crate::hash::digest(&bytes))?;
        Ok(Value::Null)
    })();
    lock.finish(result)
}

pub(super) fn recover(root: PathBuf) -> Result<Value> {
    let observer = Arc::new(Recorder {
        journal: root.join(JOURNAL),
        events: Mutex::default(),
    });
    let args = Invocation {
        root,
        interface: Some(observer.clone()),
        ..Invocation::default()
    };
    Pending::Recover.write(&args, |_| Ok(()))?;
    Ok(json!(*observer.events.lock().unwrap()))
}
