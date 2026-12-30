//! Only package commands started after publication get recovery advice.
//! Never replay argv, arbitrary subprocess messages or environment values.
use super::{Error, ErrorCode};
use crate::paths::{JOURNAL, LOCKFILE};
use std::fmt;
use std::io;
use std::process::ExitStatus;

#[derive(Debug)]
pub(super) struct PackageFailure {
    command: String,
    reason: String,
    pub(super) unlock_warning: Option<&'static str>,
}

impl Error {
    fn with_command(mut self, command: &str, reason: String) -> Self {
        self.package_failure = Some(Box::new(PackageFailure {
            command: crate::error::field(command),
            reason,
            unlock_warning: None,
        }));
        self
    }

    pub(crate) fn package_command(command: &str, outcome: io::Result<ExitStatus>) -> Self {
        let reason = match outcome {
            Err(error) => io_reason(error).into(),
            Ok(status) => exit_reason(status),
        };
        Self::new(
            ErrorCode::InstallError,
            format!("Failed to execute {command}"),
        )
        .with_command(command, reason)
    }

    /// The files and lockfile are already committed when this step runs.
    /// Preserve the underlying cancellation while reporting partial success.
    pub(crate) fn during_packages(self, command: &str) -> Self {
        if self.code == ErrorCode::UserCancelled {
            self.with_command(command, " (interrupted).".into())
        } else {
            self
        }
    }
}

fn io_reason(error: io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::NotFound => " (ENOENT). Check the command path and working directory.",
        #[cfg(unix)]
        io::ErrorKind::PermissionDenied
            if error.raw_os_error() == Some(rustix::io::Errno::PERM.raw_os_error()) =>
        {
            " (EPERM). Check execution permissions."
        }
        io::ErrorKind::PermissionDenied => " (EACCES). Check execution permissions.",
        _ => "",
    }
}

fn exit_reason(status: ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status
            .signal()
            .and_then(|s| nix::sys::signal::Signal::try_from(s).ok())
        {
            return format!(" ({signal})");
        }
    }
    match status.code() {
        Some(code) if code > 0 => format!(" (exit code {code})"),
        _ => String::new(),
    }
}

impl fmt::Display for PackageFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "Failed to execute {}{}", self.command, self.reason)?;
        writeln!(
            f,
            "Regpick saved the component files and {LOCKFILE}. Dependency installation may be incomplete."
        )?;
        if let Some(warning) = self.unlock_warning {
            writeln!(f, "{warning}")?;
        } else {
            writeln!(f, "Keep {JOURNAL} and any backups.")?;
        }
        f.write_str("Run regpick doctor in the affected project. Verify the installed packages before retrying.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn private_details_and_recovery_advice_stay_out_of_public_results() {
        let failure = Error::package_command(
            "npm",
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "private arguments",
            )),
        );
        assert_eq!(
            failure.report()["error"],
            json!({"code":"InstallError", "message":"Failed to execute npm"})
        );
        let diagnostic = failure.to_string();
        assert!(diagnostic.contains("(EACCES). Check execution permissions."));
        assert!(diagnostic.contains("regpick doctor"));
        assert!(!diagnostic.contains("private"));
        let warning = "Cannot unlock project.";
        let failure = failure.hint("generic hint").with_unlock_warning(warning);
        assert!(failure.is_package_failure());
        assert_eq!(
            failure.report()["error"],
            json!({"code":"InstallError","message":"Failed to execute npm Cannot unlock project."})
        );
        let diagnostic = failure.to_string();
        assert!(
            diagnostic.contains(warning)
                && diagnostic.contains(LOCKFILE)
                && diagnostic.contains("regpick doctor")
        );
        assert!(!diagnostic.contains("Keep ") && !diagnostic.contains("private"));
    }

    #[test]
    fn reason_and_command_cannot_inject_diagnostic_lines() {
        let error =
            Error::package_command("custom\nmanager", Err(io::Error::other("noisy details")));
        let diagnostic = error.to_string();
        assert_eq!(diagnostic.lines().count(), 4);
        assert!(diagnostic.contains(r#""custom\nmanager""#));
        assert!(!diagnostic.contains("noisy"));
        let planned = Error::new(
            ErrorCode::InstallError,
            "Cannot prepare installation commands for npm",
        );
        assert!(!planned.is_package_failure());
        assert_eq!(
            planned.to_string(),
            "[InstallError] Cannot prepare installation commands for npm"
        );
    }

    #[cfg(unix)]
    #[test]
    fn report_only_recognized_signals_and_positive_exit_codes() {
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(
            exit_reason(ExitStatus::from_raw(rustix::process::Signal::KILL.as_raw())),
            " (SIGKILL)"
        );
        assert_eq!(
            exit_reason(ExitStatus::from_raw(17 << 8)),
            " (exit code 17)"
        );
        assert_eq!(exit_reason(ExitStatus::from_raw(0)), "");
        assert!(
            io_reason(io::Error::from_raw_os_error(
                rustix::io::Errno::PERM.raw_os_error()
            ))
            .contains("EPERM")
        );
    }
}
