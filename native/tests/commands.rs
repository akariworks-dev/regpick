//! The embedded adapter bypasses the CLI parser. Its read-only intent must
//! still win over approval, even for commands without a preview mode.
use regpick_core::commands::{self, Command, Invocation};
use regpick_core::error::ErrorCode;
use std::fs;

#[test]
fn read_only_intent_precedes_writers_and_recovery() {
    let tmp = tempfile::tempdir().unwrap();
    let root = regpick_core::project_root(tmp.path()).unwrap();
    fs::create_dir(root.join("ui")).unwrap();
    fs::write(root.join("ui/a.ts"), "export const A = 1").unwrap();

    for (command, words) in [
        (Command::Init, vec![]),
        (Command::Pack, vec!["ui".into()]),
        (Command::Cache, vec!["clean".into()]),
    ] {
        for (preview, machine) in [(true, false), (false, true), (true, true)] {
            let args = Invocation {
                root: root.clone(),
                command,
                words: words.clone(),
                preview,
                machine,
                approved: true,
                offline: true,
                ..Invocation::default()
            };
            let error = commands::run(&args).unwrap_err();
            assert_eq!(error.code, ErrorCode::ValidationError);
        }
    }
    assert_eq!(root.read_dir().unwrap().count(), 1);
    assert_eq!(root.join("ui").read_dir().unwrap().count(), 1);
    // A pending operation would fail differently if the lock were entered.
    let journal = root.join(".regpick-journal.json");
    fs::write(&journal, "pending").unwrap();
    let args = Invocation {
        root,
        command: Command::Init,
        preview: true,
        ..Invocation::default()
    };
    assert_eq!(
        commands::run(&args).unwrap_err().code,
        ErrorCode::ValidationError
    );
    assert_eq!(fs::read_to_string(journal).unwrap(), "pending");
}

#[test]
fn a_different_command_or_plan_scope_cannot_select_a_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let mut args = Invocation {
        root: regpick_core::project_root(tmp.path()).unwrap(),
        command: Command::Status,
        approved: true,
        ..Invocation::default()
    };
    assert!(commands::create(&args, "registry", "app").is_err());
    assert!(commands::settings(&args).is_err());
    args.command = Command::Init;
    args.expect_plan = Some("0".repeat(64));
    assert!(commands::run(&args).is_err());
    assert!(tmp.path().read_dir().unwrap().next().is_none());
}

#[test]
fn roster_collection_returns_a_typed_report_and_keeps_missing_projects() {
    let dir = tempfile::tempdir().unwrap();
    let root = regpick_core::project_root(dir.path()).unwrap();
    let args = Invocation {
        root: root.clone(),
        command: Command::Review,
        words: vec!["projects.json".into()],
        candidate: Some("release.json".into()),
        offline: true,
        ..Default::default()
    };
    fs::write(
        root.join("release.json"),
        r#"{"name":"web","files":[{"path":"a.ts","target":"a.ts","content":"ok"}]}"#,
    )
    .unwrap();
    let projects = root.join("projects.json");
    for name in ["web", "\u{feff}web"] {
        let roster = serde_json::json!([{"project":name,"owner":"ui","artifact":"missing.json"}]);
        fs::write(&projects, roster.to_string()).unwrap();
        let result = commands::review(&args);
        if name == "web" {
            let report = result.unwrap();
            assert!(!report.ok);
            assert_eq!(report.incomplete, 1);
            assert_eq!(report.rows[0].project, "web");
            assert!(report.markdown(None).unwrap().contains("1 incomplete"));
        } else {
            assert_eq!(result.unwrap_err().code, ErrorCode::ValidationError);
        }
    }
}
