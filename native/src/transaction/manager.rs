//! Package installation runs after lockfile publication. On interruption,
//! wait for the direct child to stop before releasing the project lock.
//! Leaving the Lockfile journal marker tells recovery to warn, never rerun.
use crate::error::{Error, Result};
use crate::runtime;
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::process::{Child, Command};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PackageCommand {
    pub command: String,
    pub args: Vec<String>,
}

impl PackageCommand {
    pub(super) fn run(&self, root: &Path) -> Result<()> {
        let failed = || {
            Error::new(
                "InstallError",
                format!(
                    "Package installation failed: {}. Check your package manager and retry.",
                    self.command
                ),
            )
        };
        // Windows package managers often provide a .cmd shim. Resolve
        // PATHEXT without constructing or interpolating a shell command.
        #[cfg(windows)]
        let program =
            which::which_in(&self.command, std::env::var_os("PATH"), root).map_err(|_| failed())?;
        #[cfg(not(windows))]
        let program = &self.command;
        let mut child = runtime::run(async {
            Command::new(program)
                .args(&self.args)
                .current_dir(root)
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| failed())
        })?;
        let status = runtime::run(async { child.wait().await.map_err(|_| failed()) });
        match status {
            Ok(exit) if exit.success() => Ok(()),
            Ok(_) => Err(failed()),
            Err(error) => {
                runtime::finish(stop(&mut child));
                Err(error)
            }
        }
    }
}

async fn stop(child: &mut Child) {
    #[cfg(unix)]
    {
        use rustix::process::{Pid, Signal, kill_process};
        use std::time::Duration;
        // Match the npm adapter's grace period for cooperative managers.
        // An unreaped child's pid cannot yet have been reused.
        if let Some(pid) = child
            .id()
            .and_then(|id| i32::try_from(id).ok())
            .and_then(Pid::from_raw)
            && kill_process(pid, Signal::TERM).is_ok()
            && matches!(
                tokio::time::timeout(Duration::from_secs(5), child.wait()).await,
                Ok(Ok(_))
            )
        {
            return;
        }
    }
    // Tokio kill waits for the child as well as terminating it.
    let _ = child.kill().await;
}
