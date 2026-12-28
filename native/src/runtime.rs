//! The planner and writer are synchronous. Only network requests and
//! child pipes need an event loop. Construct it on first use and keep all
//! asynchronous work scoped to the calling command.
use crate::error::{Error, Result};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::runtime::{Builder, Runtime};
use tokio::sync::Notify;

static IO: LazyLock<std::io::Result<Runtime>> =
    LazyLock::new(|| Builder::new_current_thread().enable_all().build());
static INTERRUPTED: AtomicBool = AtomicBool::new(false);
static WAKE: Notify = Notify::const_new();

pub fn install() -> Result<()> {
    ctrlc::set_handler(interrupt)
        .map_err(|_| Error::file("Could not install the cancellation handler."))
}

pub fn interrupt() {
    INTERRUPTED.store(true, Ordering::Release);
    // There is a single synchronous waiter on the CLI thread. A permit
    // also wakes it when cancellation happened just before block_on.
    WAKE.notify_one();
}

pub fn check() -> Result<()> {
    if INTERRUPTED.load(Ordering::Acquire) {
        Err(Error::new("UserCancelled", "Operation cancelled."))
    } else {
        Ok(())
    }
}

pub fn run<T>(task: impl Future<Output = Result<T>>) -> Result<T> {
    check()?;
    let runtime = IO
        .as_ref()
        .map_err(|_| Error::file("Cannot initialize asynchronous I/O."))?;
    runtime.block_on(async {
        tokio::select! {
            biased;
            _ = WAKE.notified() => Err(Error::new("UserCancelled", "Operation cancelled.")),
            result = task => result,
        }
    })
}

/// A child must be reaped even if its parent command was interrupted.
pub fn finish(task: impl Future<Output = ()>) {
    if let Ok(runtime) = IO.as_ref() {
        runtime.block_on(task);
    }
}
