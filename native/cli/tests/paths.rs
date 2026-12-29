#![cfg(unix)]

use std::{ffi::OsStr, os::unix::ffi::OsStrExt, process::Command};

#[test]
fn non_utf8_working_directory_still_returns_a_machine_error() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().join(OsStr::from_bytes(b"work-\xff"));
    std::fs::create_dir(&cwd).unwrap();
    let result = Command::new(env!("CARGO_BIN_EXE_regpick"))
        .current_dir(&cwd)
        .args([
            "conflicts",
            "add",
            "lib.json",
            "button",
            "--offline",
            "--json",
        ])
        .output()
        .unwrap();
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
    assert!(cwd.read_dir().unwrap().next().is_none());
}
