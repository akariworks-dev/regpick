#![cfg(unix)]

use rustix::io::Errno;
use std::{ffi::OsStr, os::unix::ffi::OsStrExt, process::Command};

#[test]
fn non_utf8_working_directories_return_machine_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().join(OsStr::from_bytes(b"work-\xff"));
    let cli = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_regpick"));
        command.args([
            "conflicts",
            "add",
            "lib.json",
            "button",
            "--offline",
            "--json",
        ]);
        command
    };

    // An explicit --cwd can contain invalid bytes even on filesystems
    // that reject them in directory entries (e.g. APFS).
    assert_invalid(cli().current_dir(tmp.path()).arg("--cwd").arg(&cwd));
    assert!(tmp.path().read_dir().unwrap().next().is_none());
    if let Err(error) = std::fs::create_dir(&cwd) {
        assert_eq!(Errno::from_io_error(&error), Some(Errno::ILSEQ), "{error}");
        return;
    }
    assert_invalid(cli().current_dir(&cwd));
    assert!(cwd.read_dir().unwrap().next().is_none());
}

fn assert_invalid(command: &mut Command) {
    let result = command.output().unwrap();
    assert_eq!(result.status.code(), Some(1));
    let report: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["error"]["code"], "ValidationError");
    assert!(
        report["error"]["message"]
            .as_str()
            .unwrap()
            .contains("UTF-8")
    );
    assert!(result.stderr.is_empty());
}
