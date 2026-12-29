//! Fault injection points for the CLI's subprocess tests. This module is
//! built only when the test target requests the test-support feature.
//! Even then, core has no environment variable or input that enables a fault.
use std::cell::Cell;
use std::io;
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Fault {
    StorageFull,
    DenyPublication,
    DenyUnlock,
    DirectoryFull,
}

#[derive(Clone, Copy)]
pub struct Hooks {
    pub staged: fn(&Path),
    pub published: fn(&Path),
    pub fail_if: fn(&Path, Fault) -> io::Result<()>,
}

thread_local! {
    static HOOKS: Cell<Option<Hooks>> = const { Cell::new(None) };
}

/// Install for one synchronous operation, including unwinding.
pub fn with_hooks<T>(hooks: Hooks, run: impl FnOnce() -> T) -> T {
    struct Reset(Option<Hooks>);
    impl Drop for Reset {
        fn drop(&mut self) {
            HOOKS.set(self.0);
        }
    }
    let _reset = Reset(HOOKS.replace(Some(hooks)));
    run()
}

pub(crate) fn fail_if(path: &Path, fault: Fault) -> io::Result<()> {
    match HOOKS.get() {
        Some(hooks) => (hooks.fail_if)(path, fault),
        None => Ok(()),
    }
}

pub(crate) fn staged(path: &Path) {
    if let Some(hooks) = HOOKS.get() {
        (hooks.staged)(path);
    }
}

pub(crate) fn published(path: &Path) {
    if let Some(hooks) = HOOKS.get() {
        (hooks.published)(path);
    }
}

pub fn recover(root: &Path) -> crate::error::Result<()> {
    crate::transaction::begin(root, false)?.finish(Ok(()))
}

pub use crate::paths::{BASES, JOURNAL, WRITER};
