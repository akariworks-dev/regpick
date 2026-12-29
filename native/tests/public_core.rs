//! Exercise exactly what an external Rust caller can access. No argument
//! parser, terminal, process protocol, JS host or fault hooks.
use regpick_core::error::ErrorCode;
use regpick_core::{
    Answer, Decision, Execution, Operation, PackageConsent, PackageOutcome, Plan, Project,
    ProjectPlan, ProjectReceipt, ProjectReference, Query, Selection, Write, WriteConsent,
    questions::{Diff, Issue},
    runtime::Cancellation,
};
use serde_json::json;
use std::fs;

fn add() -> Plan {
    Plan::new(Operation::Add {
        registry: "lib.json".into(),
        components: vec!["--yes".into(), "a,b".into()],
        portable: Some(true),
        overwrite: None,
        save_base: None,
        review_documents: None,
    })
}

fn approved(reference: ProjectReference) -> Write {
    Write {
        reference,
        consent: WriteConsent {
            project: true,
            packages: PackageConsent::Deny,
        },
    }
}

fn ready(result: ProjectPlan) -> ProjectReference {
    let ProjectPlan::Ready {
        reference,
        execution: Execution::None,
        ..
    } = result
    else {
        panic!("expected an executable project plan without packages: {result:?}");
    };
    reference
}

#[test]
fn native_plan_and_write_need_no_host_or_argument_parser() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    let session = Project::open(root, true).unwrap();
    let registry = |content: &str| {
        let entries = ["--yes", "a,b"].map(
            |name| json!({"name":name,"files":[{"target":format!("{name}.ts"),"content":content}]}),
        );
        fs::write(root.join("lib.json"), serde_json::to_vec(&entries).unwrap()).unwrap();
    };
    registry("original");
    let reference = ready(session.plan(add()).unwrap());
    assert!(!root.join("--yes.ts").exists());
    let signal = Cancellation::default();
    signal.cancel();
    assert_eq!(
        signal
            .scope(|| session.apply(approved(reference.clone())))
            .unwrap_err()
            .code,
        ErrorCode::UserCancelled
    );
    assert!(!root.join("--yes.ts").exists());

    assert!(matches!(
        session.apply(approved(reference.clone())).unwrap(),
        ProjectReceipt::Applied {
            packages: PackageOutcome::None,
            ..
        }
    ));
    assert_eq!(
        fs::read_to_string(root.join("--yes.ts")).unwrap(),
        "original"
    );
    let path = root.join("a,b.ts");
    fs::write(&path, "edit").unwrap();
    assert!(matches!(
        session.apply(approved(reference)).unwrap(),
        ProjectReceipt::Stale
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "edit");

    registry("new version");
    let update = Plan::new(Operation::Update {
        registry: None,
        components: None,
        exclude: None,
        merge: Some(true),
        portable: Some(true),
        overwrite: None,
        save_base: None,
        review_documents: None,
    });
    let ProjectPlan::NeedsDecision(draft) = session.plan(update).unwrap() else {
        panic!("expected conflict")
    };
    let question = &draft.questions[0];
    assert_eq!(question.path, "a,b.ts");
    assert_eq!(question.diff, Diff::Omitted);
    assert!(matches!(question.issue, Some(Issue::Text(_))));
    let id = question.id.clone();
    let resolved = draft
        .resume(vec![Selection::Single(Decision {
            id,
            choice: Answer::Local,
        })])
        .unwrap();
    let reference = ready(session.plan(resolved).unwrap());
    assert_eq!(reference.answers.len(), 1);
    let mut altered = reference.clone();
    altered.answers[0].choice = Answer::Registry;
    assert!(matches!(
        session.apply(approved(altered)).unwrap(),
        ProjectReceipt::Stale
    ));
    assert!(matches!(
        session.apply(approved(reference)).unwrap(),
        ProjectReceipt::Applied { .. }
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "edit");
    assert_eq!(
        fs::read_to_string(root.join("--yes.ts")).unwrap(),
        "new version"
    );

    fs::write(
        root.join("regpick.config.mjs"),
        "export default { install: {} };",
    )
    .unwrap();
    let error = session.plan(add()).unwrap_err();
    assert_eq!(error.code, ErrorCode::ConfigError);
    assert!(error.message.contains("extension host"));
}

#[test]
#[cfg(unix)]
fn project_and_physical_targets_must_have_lossless_json_paths() {
    use std::ffi::OsStr;
    use std::os::unix::{ffi::OsStrExt, fs::symlink};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let invalid = root.join(OsStr::from_bytes(b"ui-\xff"));
    fs::create_dir(&invalid).unwrap();
    symlink(&invalid, root.join("ui")).unwrap();
    for path in [&invalid, &root.join("ui")] {
        let Err(error) = Project::open(path, true) else {
            panic!("accepted a non-UTF-8 physical root");
        };
        assert_eq!(error.code, ErrorCode::ValidationError);
    }

    let project = Project::open(root, true).unwrap();
    let file = invalid.join("button.ts");
    fs::write(&file, "local").unwrap();
    fs::write(
        root.join("lib.json"),
        r#"[{"name":"--yes","files":[{"target":"ui/button.ts","content":"new"}]},
            {"name":"a,b","files":[{"target":"b.ts","content":"b"}]}]"#,
    )
    .unwrap();
    let error = project.plan(add()).unwrap_err();
    assert_eq!(error.code, ErrorCode::ValidationError);
    assert!(error.message.contains("UTF-8"));
    assert_eq!(fs::read_to_string(file).unwrap(), "local");
    assert!(!root.join("b.ts").exists());
    assert!(!root.join(regpick_core::LOCKFILE).exists());
}

#[test]
fn malformed_declarative_requests_cannot_broaden_the_operation() {
    let project = tempfile::tempdir().unwrap();
    let session = Project::open(project.path(), true).unwrap();
    for request in [
        json!({"kind":"update","components":[]}),
        json!({"kind":"remove","components":[""]}),
        json!({"kind":"track","registry":" local","components":["x"]}),
        json!({"kind":"add","registry":"local","components":["x "]}),
    ] {
        let operation = serde_json::from_value(request).unwrap();
        assert_eq!(
            session.plan(Plan::new(operation)).unwrap_err().code,
            ErrorCode::ValidationError
        );
    }
    for request in [
        json!({"kind":"update","components":null}),
        json!({"kind":"update","merge":null}),
        json!({"kind":"update","commands":[]}),
    ] {
        assert!(serde_json::from_value::<Operation>(request).is_err());
    }
    assert!(fs::read_dir(project.path()).unwrap().next().is_none());
}

#[test]
fn public_queries_reject_incomplete_selections_before_evaluating_config() {
    use regpick_core::Update;
    let project = tempfile::tempdir().unwrap();
    let session = Project::open(project.path(), true).unwrap();
    for query in [
        Query::Update(Update {
            components: Some(vec![]),
            ..Default::default()
        }),
        Query::Candidate(Update {
            registry: Some("ui".into()),
            ..Default::default()
        }),
        Query::Validate {
            source: "ui".into(),
            format: None,
            registry: Some("ui".into()),
            components: None,
        },
        Query::List {
            source: Some(" ui".into()),
        },
    ] {
        let error = session.query(query).unwrap_err();
        assert_eq!(error.report()["error"]["code"], "ValidationError");
    }
    assert!(fs::read_dir(project.path()).unwrap().next().is_none());
}
