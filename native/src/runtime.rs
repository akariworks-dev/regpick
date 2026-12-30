//! The planner and writer are synchronous. Only network requests and
//! child pipes need an event loop. Construct it on first use and keep all
//! asynchronous work scoped to the calling command.
use crate::error::{Error, ErrorCode, Result};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use tokio::runtime::{Builder, Runtime};
use tokio::sync::Notify;

static IO: LazyLock<std::io::Result<Runtime>> =
    LazyLock::new(|| Builder::new_current_thread().enable_all().build());
/// A one-shot cancellation signal for a synchronous operation. A caller
/// can cancel from another thread without affecting other projects.
#[derive(Clone, Default)]
pub struct Cancellation(Arc<Signal>);

#[derive(Default)]
struct Signal {
    interrupted: AtomicBool,
    wake: Notify,
}

thread_local! {
    static CURRENT: RefCell<Cancellation> = RefCell::default();
}

impl Cancellation {
    pub fn current() -> Self {
        CURRENT.with_borrow(Clone::clone)
    }

    pub fn cancel(&self) {
        self.0.interrupted.store(true, Ordering::Release);
        self.0.wake.notify_waiters();
    }

    fn requested(&self) -> bool {
        self.0.interrupted.load(Ordering::Acquire)
    }

    async fn cancelled(&self) {
        // Register before observing the sticky flag. A signal in between
        // cannot be lost, including when several operations share a token.
        let wake = self.0.wake.notified();
        if !self.requested() {
            wake.await;
        }
    }

    /// Install this token for the duration of a blocking operation on this
    /// thread. Restore the host's previous token on return or unwind.
    pub fn scope<T>(&self, operation: impl FnOnce() -> T) -> T {
        struct Reset(Cancellation);
        impl Drop for Reset {
            fn drop(&mut self) {
                CURRENT.with_borrow_mut(|current| std::mem::swap(current, &mut self.0));
            }
        }
        let _restore = Reset(CURRENT.replace(self.clone()));
        operation()
    }
}

fn cancelled() -> Error {
    Error::new(ErrorCode::UserCancelled, "Operation cancelled.")
}

pub fn check() -> Result<()> {
    if CURRENT.with_borrow(Cancellation::requested) {
        Err(cancelled())
    } else {
        Ok(())
    }
}

/// Drive asynchronous I/O from a synchronous adapter. Async hosts should
/// call the synchronous project API on a blocking worker.
pub fn run<T>(task: impl Future<Output = Result<T>>) -> Result<T> {
    check()?;
    let runtime = IO
        .as_ref()
        .map_err(|_| Error::file("Cannot initialize asynchronous I/O."))?;
    let token = Cancellation::current();
    runtime.block_on(async {
        tokio::select! {
            biased;
            _ = token.cancelled() => Err(cancelled()),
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, thread, time::Duration};

    #[test]
    fn cancellation_wakes_pending_io_and_leaves_other_scopes_alone() {
        let signal = Cancellation::default();
        let (ready, started) = mpsc::channel();
        thread::scope(|threads| {
            let client = threads.spawn(|| {
                signal.scope(|| {
                    run(async {
                        ready.send(()).unwrap();
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        Ok(())
                    })
                })
            });
            started.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(check().is_ok());
            signal.cancel();
            assert_eq!(
                client.join().unwrap().unwrap_err().code,
                ErrorCode::UserCancelled
            );
            assert!(run(async { Ok(()) }).is_ok());
            signal.scope(|| {
                assert!(run(async { Ok(()) }).is_err());
                assert!(Cancellation::default().scope(check).is_ok());
                assert!(check().is_err());
            });
            assert!(check().is_ok());
        });
    }

    #[tokio::test(flavor = "current_thread")]
    async fn synchronous_adapter_can_be_embedded_in_a_tokio_worker() {
        tokio::task::spawn_blocking(|| run(async { Ok(()) }))
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn unwinding_does_not_cancel_the_parent() {
        let _ = std::panic::catch_unwind(|| {
            Cancellation::default().scope(|| {
                Cancellation::current().cancel();
                panic!("client panic");
            });
        });
        assert!(check().is_ok());
    }
}
