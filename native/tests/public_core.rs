//! Exercise exactly what an external Rust caller can access. No argument
//! parser, terminal, process protocol, JS host or fault hooks.
use regpick_core::error::ErrorCode;
use regpick_core::{
    Add, Answer, ConflictRequest, Execution, Network, Operation, PackageOutcome, Plan, Project,
    ProjectPlan, ProjectReceipt, ProjectReference, Query, Remove, Selection, Track, Update,
    UpdatePreview, UpdateSource, WriteConsent,
    questions::{ConflictCounts, Diff, DraftQuestions, Issue, PackageReason, ResourceConflict},
    runtime::Cancellation,
};
use serde_json::json;
use std::fs;

fn add() -> Add {
    Add {
        portable: Some(true),
        ..Add::new("lib.json", ["--yes", "a,b"])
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
    let session = Project::open(root, Network::Offline).unwrap();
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
            .scope(|| session.apply(reference.clone(), WriteConsent::ProjectOnly))
            .unwrap_err()
            .code,
        ErrorCode::UserCancelled
    );
    assert!(!root.join("--yes.ts").exists());

    assert!(matches!(
        session
            .apply(reference.clone(), WriteConsent::ProjectOnly)
            .unwrap(),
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
        session.apply(reference, WriteConsent::ProjectOnly).unwrap(),
        ProjectReceipt::Stale
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "edit");

    registry("new version");
    let update = Update {
        merge: Some(true),
        portable: Some(true),
        ..Update::default()
    };
    let ProjectPlan::NeedsDecision(draft) = session.plan(update).unwrap() else {
        panic!("expected conflict")
    };
    let DraftQuestions::Files(files) = &draft.questions else {
        panic!("expected a file decision")
    };
    let [question] = files.as_slice() else {
        panic!("expected one file")
    };
    assert_eq!(question.path, "a,b.ts");
    assert_eq!(question.diff, Diff::Omitted);
    assert!(matches!(question.issue, Some(Issue::Text(_))));
    let keep = Selection::single(&question.id, Answer::Local);
    let resolved = draft.resume([keep]).unwrap();
    let reference = ready(session.plan(resolved).unwrap());
    assert_eq!(reference.answers.len(), 1);
    let mut altered = reference.clone();
    altered.answers[0].choice = Answer::Registry;
    assert!(matches!(
        session.apply(altered, WriteConsent::ProjectOnly).unwrap(),
        ProjectReceipt::Stale
    ));
    assert!(matches!(
        session.apply(reference, WriteConsent::ProjectOnly).unwrap(),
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
#[cfg(any(unix, windows))]
fn malformed_project_names_are_rejected_before_filesystem_lookup() {
    #[cfg(unix)]
    let name = {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        OsStr::from_bytes(b"ui-\xff")
    };
    #[cfg(windows)]
    let name = {
        use std::{ffi::OsString, os::windows::ffi::OsStringExt};
        OsString::from_wide(&[0xd800])
    };
    let dir = tempfile::tempdir().unwrap();
    // The replacement character is itself legal. Lossy conversion would
    // silently select this different, existing project.
    let other = dir.path().join(name.to_string_lossy().as_ref());
    fs::create_dir(&other).unwrap();
    Project::open(&other, Network::Offline).unwrap();
    let Err(error) = Project::open(dir.path().join(name), Network::Offline) else {
        panic!("accepted a non-Unicode project name");
    };
    assert_eq!(error.code, ErrorCode::ValidationError);
    assert!(error.message.contains("UTF-8"));
}

#[test]
#[cfg(unix)]
fn project_and_physical_targets_must_have_lossless_json_paths() {
    use rustix::io::Errno;
    use std::ffi::OsStr;
    use std::os::unix::{ffi::OsStrExt, fs::symlink};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let invalid = root.join(OsStr::from_bytes(b"ui-\xff"));
    // APFS rejects this directory entry. Check physical aliases wherever
    // the filesystem supports such names, and surface all other errors.
    if let Err(error) = fs::create_dir(&invalid) {
        assert_eq!(Errno::from_io_error(&error), Some(Errno::ILSEQ), "{error}");
        return;
    }
    symlink(&invalid, root.join("ui")).unwrap();
    for path in [&invalid, &root.join("ui")] {
        let Err(error) = Project::open(path, Network::Offline) else {
            panic!("accepted a non-UTF-8 physical root");
        };
        assert_eq!(error.code, ErrorCode::ValidationError);
    }

    let project = Project::open(root, Network::Offline).unwrap();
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
fn a_candidate_and_its_installed_registry_are_one_preview_source() {
    for invalid in [
        json!({"command":"candidate","options":{"registry":"lib.json"}}),
        json!({"command":"candidate","options":{"candidate":"next.json"}}),
        json!({"command":"update","options":{"candidate":"next.json"}}),
        json!({"command":"candidate","options":{"candidate":null,"registry":"lib.json"}}),
        json!({"command":"update","options":{"candidate":"next.json","registry":null}}),
        json!({"command":"candidate","options":{"candidate":"next.json","registry":"lib.json","yes":true}}),
    ] {
        assert!(
            serde_json::from_value::<Query>(invalid.clone()).is_err(),
            "{invalid}"
        );
        assert!(
            serde_json::from_str::<Query>(&invalid.to_string()).is_err(),
            "{invalid}"
        );
    }
    assert_eq!(
        serde_json::from_str::<UpdatePreview>("{}").unwrap().source,
        UpdateSource::All
    );
    let live: UpdatePreview = serde_json::from_str(r#"{"registry":"lib.json"}"#).unwrap();
    assert_eq!(live.source, UpdateSource::Registry("lib.json".into()));
    assert!(serde_json::from_str::<UpdatePreview>(r#"{"candidate":"next.json"}"#).is_err());
    assert!(
        serde_json::from_str::<UpdatePreview>(r#"{"registry":"one","reg\u0069stry":"two"}"#)
            .is_err()
    );
}

#[test]
fn a_candidate_requires_tracked_components_even_when_the_lockfile_is_missing() {
    use sha2::{Digest, Sha256};

    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    let session = Project::open(root, Network::Offline).unwrap();
    let live = session
        .query(Query::Update(UpdatePreview::default()))
        .unwrap();
    assert_eq!(live["reason"], "no_components");
    let preview = || {
        Query::Update(UpdatePreview {
            source: UpdateSource::Candidate {
                registry: "lib.json".into(),
                path: "next.json".into(),
            },
            ..Default::default()
        })
    };
    let wire = |command| {
        serde_json::from_value::<Query>(json!({
            "command": command, "options": {"registry": "lib.json", "candidate": "next.json"}
        }))
        .unwrap()
    };
    for query in [preview(), wire("update"), wire("candidate")] {
        let error = session.query(query).unwrap_err();
        assert_eq!(error.code, ErrorCode::ValidationError);
        assert_eq!(
            error.report()["error"]["details"],
            json!({"reason":"no_components"})
        );
    }
    assert!(fs::read_dir(root).unwrap().next().is_none());
    let catalog = r#"[{"name":"a","files":[{"target":"a.ts","content":"one"}]}]"#;
    fs::write(root.join("lib.json"), catalog).unwrap();
    fs::write(root.join("next.json"), catalog).unwrap();
    let reference = ready(session.plan(Add::new("lib.json", ["a"])).unwrap());
    assert!(matches!(
        session.apply(reference, WriteConsent::ProjectOnly).unwrap(),
        ProjectReceipt::Applied {
            packages: PackageOutcome::None,
            ..
        }
    ));
    let current = session.query(preview()).unwrap();
    for command in ["candidate", "update"] {
        assert_eq!(session.query(wire(command)).unwrap(), current);
    }
    assert_eq!(current["reason"], "no_updates");
    assert_eq!(current["candidateId"], hex::encode(Sha256::digest(catalog)));
    assert_eq!(current["externalDependencies"], json!([]));
    assert_eq!(current["scope"], json!({"registries": 1, "components": 1}));
    assert!(current.get("planId").is_none());
}

#[test]
fn malformed_declarative_requests_cannot_broaden_the_operation() {
    let project = tempfile::tempdir().unwrap();
    let session = Project::open(project.path(), Network::Offline).unwrap();
    for request in [
        json!({"kind":"update","components":[]}),
        json!({"kind":"remove","components":[""]}),
        json!({"kind":"track","registry":" local","components":["x"]}),
        json!({"kind":"add","registry":"local","components":["x "]}),
    ] {
        let operation: Operation = serde_json::from_value(request).unwrap();
        assert_eq!(
            session.plan(operation).unwrap_err().code,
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
    let project = tempfile::tempdir().unwrap();
    let session = Project::open(project.path(), Network::Offline).unwrap();
    for query in [
        Query::Update(UpdatePreview {
            components: Some(vec![]),
            ..Default::default()
        }),
        Query::Update(UpdatePreview {
            source: UpdateSource::Candidate {
                registry: "ui".into(),
                path: " ".into(),
            },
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

#[test]
fn operation_constructors_keep_v1_presence_and_selection_order() {
    let registry = "ui.json";
    let components = ["z", "a"];
    for (operation, expected) in [
        (
            Operation::from(Add::new(registry, components)),
            json!({"kind":"add","registry":registry,"components":components}),
        ),
        (
            Operation::from(Track::new(registry, components)),
            json!({"kind":"track","registry":registry,"components":components}),
        ),
        (
            Operation::from(Remove::new(components)),
            json!({"kind":"remove","components":components}),
        ),
        (Operation::from(Update::default()), json!({"kind":"update"})),
        (
            Operation::from(Update {
                portable: Some(true),
                save_base: Some(false),
                review_documents: Some(false),
                ..Update::default()
            }),
            json!({"kind":"update","portable":true,"saveBase":false,"reviewDocuments":false}),
        ),
    ] {
        assert_eq!(json!(operation), expected);
        assert_eq!(
            serde_json::from_value::<Operation>(expected).unwrap(),
            operation
        );
    }
    for kind in ["add", "remove", "track", "update"] {
        let mut invalid = json!({"kind":kind,"components":components,"cwd":"."});
        if kind != "remove" {
            invalid["registry"] = registry.into();
        }
        assert!(serde_json::from_value::<Operation>(invalid).is_err());
    }
}

#[test]
fn rust_inputs_require_named_fields_even_when_parsed_separately() {
    fn rejects<T: serde::de::DeserializeOwned>(input: serde_json::Value) {
        assert!(
            serde_json::from_str::<T>(&input.to_string()).is_err(),
            "{input}"
        );
        assert!(
            serde_json::from_value::<T>(input.clone()).is_err(),
            "{input}"
        );
    }
    // [] is not an explicit request to update every component.
    rejects::<Update>(json!([]));
    rejects::<UpdatePreview>(json!([]));
    let positional = json!(["ui.json", ["button"]]);
    rejects::<Add>(positional.clone());
    rejects::<Track>(positional.clone());
    rejects::<Remove>(positional);
    rejects::<Answer>(json!({"local":null}));
    rejects::<Answer>(json!(0));
    let id = "a".repeat(64);
    rejects::<Selection>(json!([id, "local"]));
    rejects::<Selection>(json!([[id], "local"]));
    rejects::<Selection>(json!({"id":id,"ids":[id],"choice":"local"}));
    assert_eq!(
        serde_json::from_value::<Selection>(json!({"ids":[id],"choice":"local"})).unwrap(),
        Selection::group([&id], Answer::Local)
    );
    let resume = json!({"draftId":id,"answers":[{"id":id,"choice":"local"}]});
    let request = json!({"kind":"update"});
    rejects::<Plan>(json!([request, [], resume, {}]));
    assert!(
        serde_json::from_value::<Plan>(
            json!({"request":request,"answers":[],"resume":resume,"display":{}})
        )
        .is_ok()
    );
    assert_eq!(
        serde_json::from_str::<Update>("{}").unwrap(),
        Update::default()
    );
    let update: Update = serde_json::from_str(r#"{"reviewDocuments":false}"#).unwrap();
    assert_eq!(json!(update), json!({"reviewDocuments":false}));
    for raw in [
        r#"{"merge":false,"mer\u0067e":true}"#,
        r#"{"merge":null}"#,
        r#"{"mergee":true}"#,
    ] {
        assert!(serde_json::from_str::<Update>(raw).is_err());
        assert!(serde_json::from_str::<UpdatePreview>(raw).is_err());
    }
    for choice in [Answer::Local, Answer::Registry, Answer::SkipComponent] {
        assert_eq!(
            serde_json::from_value::<Answer>(json!(choice)).unwrap(),
            choice
        );
    }
}

#[test]
fn the_query_decoder_requires_string_tags_and_named_options() {
    use serde::Deserialize;

    let status = json!({"command":"status","options":{}});
    assert!(matches!(Query::deserialize(status), Ok(Query::Status {})));
    for invalid in [
        json!({"command":{"status":null},"options":{}}),
        json!({"command":"doctor","options":[true]}),
        json!(["status", {}]),
    ] {
        assert!(Query::deserialize(invalid.clone()).is_err());
        assert!(serde_json::from_value::<Query>(invalid).is_err());
    }
    let repeated = r#"{"command":"list","options":{"source":"a","sou\u0072ce":"b"}}"#;
    assert!(serde_json::from_str::<Query>(repeated).is_err());
}

#[test]
fn persisted_references_accept_only_named_records_and_literal_choices() {
    let request = json!({"kind":"add","registry":"lib.json","components":["a"]});
    let id = "a".repeat(64);
    let digest = "b".repeat(64);
    let reference =
        |answer| json!({"version":1,"request":request,"answers":[answer],"planId":digest});
    let valid = reference(json!({"choice":"local","id":id}));
    let parsed = serde_json::from_value::<ProjectReference>(valid.clone()).unwrap();
    assert_eq!(json!(parsed), valid);
    for invalid in [
        json!([1, request, valid["answers"], digest]),
        reference(json!(["local", id])),
        reference(json!({"choice":{"local":null},"id":id})),
    ] {
        assert!(serde_json::from_value::<ProjectReference>(invalid).is_err());
    }
    let raw = valid.to_string().replace(
        r#""choice":"local""#,
        r#""choice":"registry","choice":"local""#,
    );
    assert!(serde_json::from_str::<ProjectReference>(&raw).is_err());
}

#[test]
fn display_options_preserve_references_and_rejection_of_unknown_fields() {
    let root = tempfile::tempdir().unwrap();
    let session = Project::open(root.path(), Network::Offline).unwrap();
    fs::write(
        root.path().join("ui.json"),
        r#"[{
        "name":"a","files":[{"target":"a.ts","content":"new"}]
    }]"#,
    )
    .unwrap();
    let add = Add::new("ui.json", ["a"]);
    let reference = ready(session.plan(add.clone()).unwrap());
    let displayed = session
        .plan(Plan::new(add).with_diff().with_explanation())
        .unwrap();
    let ProjectPlan::Ready {
        reference: copied,
        view,
        ..
    } = displayed
    else {
        panic!("expected ready")
    };
    assert_eq!(reference, copied);
    assert!(
        view["components"][0]["files"]["details"][0]["diff"].is_string(),
        "{view}"
    );
    let encoded = json!(reference);
    let roundtrip: ProjectReference = serde_json::from_value(encoded.clone()).unwrap();
    assert_eq!(reference, roundtrip);
    let mut invalid = encoded;
    invalid["consent"] = json!({"project":true,"packages":"allow"});
    assert!(serde_json::from_value::<ProjectReference>(invalid).is_err());
    assert!(!root.path().join("a.ts").exists());
    assert!(matches!(
        session.apply(roundtrip, WriteConsent::ProjectOnly).unwrap(),
        ProjectReceipt::Applied { .. }
    ));
}

#[test]
fn conflict_review_keeps_only_disputed_package_owners_and_separates_warnings() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let project = Project::open(root, Network::Offline).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"dependencies":{"dep":"1.0.0","unknown":"workspace:*"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("ui.json"),
        r#"[
        {"name":"z","files":[],"dependencies":["dep@^2","unrelated"],"devDependencies":["dep@^2"]},
        {"name":"c","files":[],"dependencies":["unknown@^1"]},
        {"name":"a","files":[],"devDependencies":["dep@^2"]}
    ]"#,
    )
    .unwrap();
    let review = project
        .conflicts(Add::new("ui.json", ["z", "c", "a"]))
        .unwrap();
    assert_eq!(
        review.counts(),
        ConflictCounts {
            package: 1,
            ..ConflictCounts::default()
        }
    );
    assert_eq!(review.unverified_packages(), ["unknown"]);
    let [
        ResourceConflict::Package {
            name,
            reason,
            owners,
        },
    ] = review.conflicts()
    else {
        panic!("{review:?}")
    };
    assert_eq!(name, "dep");
    assert_eq!(*reason, PackageReason::Incompatible);
    assert_eq!(owners, &["a", "z"]);
    assert!(review.draft.is_none());
    let report = json!(review);
    assert_eq!(report["total"], 1);
    assert_eq!(report["status"], "reviewed");
    assert_eq!(report["version"], 1);
    for key in ["schemaVersion", "command", "operation", "draft", "ref"] {
        assert!(report.get(key).is_none());
    }
    assert!(!root.join(regpick_core::LOCKFILE).exists());
}

#[test]
fn typecheck_flags_map_to_explicit_read_only_settings() {
    use regpick_core::Typecheck;
    for (wire, expected) in [
        (json!({}), None),
        (json!({"typecheck": false}), None),
        (json!({"typecheck": true}), Some(Typecheck::Default)),
        (
            json!({"typecheck": "ui.json"}),
            Some(Typecheck::Project("ui.json".into())),
        ),
    ] {
        let options: UpdatePreview = serde_json::from_value(wire).unwrap();
        assert_eq!(options.typecheck, expected);
    }
    assert!(serde_json::from_value::<UpdatePreview>(json!({"typecheck":null})).is_err());
    assert!(
        serde_json::from_value::<Operation>(json!({"kind":"update","typecheck":true})).is_err()
    );
}

#[test]
fn only_complete_compiler_evidence_exposes_an_update_id() {
    use regpick_core::{
        Http, Typecheck,
        extensions::{ExtensionHost, Extensions},
    };
    use serde_json::Value;

    struct Compiler;
    impl ExtensionHost for Compiler {
        fn invoke(
            &mut self,
            request: &Value,
            _: Option<&Http>,
        ) -> regpick_core::error::Result<Value> {
            assert_eq!(request["method"], "typecheck");
            assert_eq!(request["sources"].as_array().unwrap().len(), 1);
            let mut answer =
                json!({"status":"passed","checkedFiles":1,"diagnosticCount":0,"diagnostics":[]});
            match request["config"].as_str().unwrap() {
                "tsconfig.json" => (),
                "wrong-count" => answer["checkedFiles"] = 2.into(),
                "unexpected-diagnostic" => answer["diagnostics"] = json!([{"code":1}]),
                "no-changes" => answer = json!({"status":"no_changes"}),
                _ => panic!("unexpected compiler configuration"),
            }
            Ok(answer)
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let project = Project::open(root, Network::Offline)
        .unwrap()
        .with_extensions(Extensions::new(|_| Ok(Box::new(Compiler))));
    let registry = |content: &str| {
        fs::write(
            root.join("ui.json"),
            json!([
                {"name":"a","files":[{"target":"a.ts","content":content}]}
            ])
            .to_string(),
        )
        .unwrap()
    };
    registry("one");
    let add = ready(project.plan(Add::new("ui.json", ["a"])).unwrap());
    assert!(matches!(
        project.apply(add, WriteConsent::ProjectOnly).unwrap(),
        ProjectReceipt::Applied { .. }
    ));
    let preview = |typecheck| {
        project
            .query(Query::Update(UpdatePreview {
                typecheck,
                ..Default::default()
            }))
            .unwrap()
    };
    let current = preview(Some(Typecheck::Default));
    assert_eq!(current["typecheck"]["status"], "no_changes");
    assert!(current.get("planId").is_none());
    registry("two");
    let unchecked = preview(None);
    let checked = preview(Some(Typecheck::Default));
    assert!(unchecked["planId"].is_string());
    assert_eq!(checked["typecheck"]["status"], "passed");
    assert_eq!(checked["planId"], unchecked["planId"]);
    for input in ["wrong-count", "unexpected-diagnostic", "no-changes"] {
        let result = preview(Some(Typecheck::Project(input.into())));
        assert_eq!(result["typecheck"]["status"], "incomplete", "{result}");
        assert!(result.get("planId").is_none());
    }
    assert_eq!(fs::read_to_string(root.join("a.ts")).unwrap(), "one");
}

#[test]
fn dynamic_conflict_requests_use_the_same_two_operations_as_rust_callers() {
    for op in [Operation::from(add()), Operation::from(Update::default())] {
        let request = ConflictRequest::try_from(op.clone()).unwrap();
        assert_eq!(json!(request), json!(op));
        assert_eq!(Operation::from(request), op);
    }
    for op in [
        Operation::from(Track::new("ui.json", ["button"])),
        Operation::from(Remove::new(["button"])),
    ] {
        assert!(serde_json::from_value::<ConflictRequest>(json!(op)).is_err());
        assert_eq!(
            ConflictRequest::try_from(op).unwrap_err().code,
            ErrorCode::ValidationError
        );
    }
}
