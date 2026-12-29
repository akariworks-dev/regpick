//! Exercise the interactive command and project reader with identical evidence.
//! Test choices are typed callbacks at the real host boundary.
use regpick_core::{
    Answer, LOCKFILE, Network, Project, ProjectPlan, Selection, Update,
    commands::{self, Command, Invocation},
    error::{Error, ErrorCode, Result},
    interaction::{
        Change, Confirm, DocumentAnswer, DocumentReview, FileIndex, FileSelection, Interaction,
        Proposal, Resolution, ReviewContext, ReviewDecision,
    },
    questions::{DraftQuestions, Member, Reason, ResourceConflict},
};
use serde_json::json;
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

#[derive(Debug, Default)]
struct Reviewer {
    group: Vec<usize>,
    picks: Option<Vec<usize>>,
    plan: OnceLock<String>,
    edit: Option<PathBuf>,
}

impl Interaction for Reviewer {
    fn components(&self, options: &[(&str, &str)]) -> Result<Vec<usize>> {
        assert_eq!(options.len(), 1);
        Ok(self.picks.clone().unwrap())
    }

    fn updates(&self, options: &[&Change], guided: bool) -> Result<Vec<usize>> {
        assert!(guided);
        Ok(self
            .picks
            .clone()
            .unwrap_or_else(|| (0..options.len()).collect()))
    }

    fn files(
        &self,
        _: &ReviewContext<'_>,
        changes: &[Change],
        pending: &VecDeque<FileIndex>,
    ) -> Result<FileSelection> {
        match pending.len() {
            3 => Ok(FileSelection::Group(self.group.clone(), Answer::Registry)),
            1 => {
                let (i, j) = pending[0];
                let expected = ["a.ts", "b.ts", "c.ts"]
                    .into_iter()
                    .enumerate()
                    .find(|(k, _)| !self.group.contains(k))
                    .unwrap()
                    .1;
                assert_eq!(changes[i].files[j].path, expected);
                Ok(FileSelection::Single(Answer::Local))
            }
            _ => panic!("a group can only resolve selected questions"),
        }
    }

    fn document(&self, review: DocumentReview<'_>) -> Result<DocumentAnswer> {
        assert_eq!(review.path, "tokens.json");
        assert_eq!(review.owners.len(), 1);
        Ok(DocumentAnswer::Choose(Resolution::Registry))
    }

    fn confirm(&self, choice: Confirm) -> Result<()> {
        assert!(matches!(choice, Confirm::Documents));
        Ok(())
    }

    fn review(&self, _: &ReviewContext<'_>, plan: &Proposal<'_>) -> Result<ReviewDecision> {
        self.plan.set(hex::encode(plan.id.unwrap())).unwrap();
        if let Some(path) = &self.edit {
            fs::write(path, "late editor change")?;
            return Ok(ReviewDecision::Apply);
        }
        Ok(ReviewDecision::Cancel)
    }
}

fn install(root: &Path) {
    fs::write(
        root.join("regpick.config.json"),
        r#"{"install":{"jsonTargets":["tokens.json"]}}"#,
    )
    .unwrap();
    fs::write(
        root.join("tokens.json"),
        r#"{"accent":1,"private":"never publish"}"#,
    )
    .unwrap();
    manifest(root, "base", 1);
    commands::run(&Invocation {
        command: Command::Add,
        root: root.into(),
        words: vec!["lib.json".into(), "theme".into()],
        approved: true,
        offline: true,
        ..Default::default()
    })
    .unwrap();
    for file in ["a.ts", "b.ts", "c.ts"] {
        fs::write(root.join(file), "mine").unwrap();
    }
    fs::write(
        root.join("tokens.json"),
        r#"{"accent":2,"private":"never publish"}"#,
    )
    .unwrap();
    manifest(root, "incoming", 3);
}

fn manifest(root: &Path, content: &str, accent: u8) {
    let files = ["a.ts", "b.ts", "c.ts"]
        .map(|target| json!({"target":target,"path":target,"content":content}));
    fs::write(
        root.join("lib.json"),
        json!([{"name":"theme","files":files,
        "jsonProperties":[{"path":"tokens.json","pointer":"/accent","value":accent}]}])
        .to_string(),
    )
    .unwrap();
}

fn guide(root: &Path, ui: Arc<Reviewer>) -> Error {
    commands::run(&Invocation {
        root: root.into(),
        command: Command::Update,
        interactive: true,
        bare: true,
        guided: true,
        offline: true,
        interface: Some(ui),
        ..Default::default()
    })
    .unwrap_err()
}

fn planned(root: &Path, group: &[usize; 2]) -> String {
    let project = Project::open(root, Network::Offline).unwrap();
    let plan = Update {
        merge: Some(true),
        save_base: Some(false),
        review_documents: Some(true),
        ..Update::default()
    };
    let report = project.conflicts(plan.clone()).unwrap();
    assert_eq!(report.counts().file, 3);
    assert_eq!(report.counts().json_property, 1);
    assert!(matches!(
        report.conflicts().last(),
        Some(ResourceConflict::Document(_))
    ));
    assert!(
        !serde_json::to_string(&report)
            .unwrap()
            .contains("never publish")
    );
    let draft = report.draft.expect("expected file choices");
    assert_eq!(json!(draft), json!(project.plan(plan).unwrap()));
    assert_eq!(json!(draft)["status"], "needs_decision");
    let DraftQuestions::Files(files) = &draft.questions else {
        panic!("expected file choices")
    };
    assert!(json!(draft).get("documents").is_none());
    let ids: Vec<_> = files.iter().map(|q| q.id.clone()).collect();
    assert_eq!(ids.len(), 3);
    let remaining = (0..ids.len()).find(|i| !group.contains(i)).unwrap();
    let next = draft
        .resume([
            Selection::group(group.iter().map(|&i| &ids[i]), Answer::Registry),
            Selection::single(&ids[remaining], Answer::Local),
        ])
        .unwrap();
    let ProjectPlan::NeedsDecision(draft) = project.plan(next).unwrap() else {
        panic!("expected document choice")
    };
    let DraftQuestions::Documents(documents) = &draft.questions else {
        panic!("expected a document choice")
    };
    assert_eq!(json!(draft)["questions"], json!([]));
    assert_eq!(json!(draft)["documents"], json!(documents));
    assert!(
        !serde_json::to_string(&draft)
            .unwrap()
            .contains("never publish")
    );
    let [document] = documents.as_slice() else {
        panic!("expected one document")
    };
    assert!(document.allow_registry);
    assert_eq!(document.conflict.path, "tokens.json");
    // The identical value existed before add, so it was never managed.
    assert_eq!(document.conflict.reason, Reason::LocalValue);
    assert!(matches!(&document.conflict.member,
        Member::JsonProperty { pointer } if pointer == "/accent"
    ));
    let accept = Selection::single(&document.id, Answer::Registry);
    let plan = draft.resume([accept]).unwrap();
    let ProjectPlan::Ready { reference, .. } = project.plan(plan).unwrap() else {
        panic!("expected reviewed plan")
    };
    reference.plan_id
}

#[test]
fn command_and_project_bind_the_same_manual_choices_and_reject_late_edits() {
    for (group, edit) in [
        ([0, 1], None),
        ([0, 2], None),
        ([1, 2], None),
        ([0, 1], Some("a.ts")),
        ([0, 1], Some("tokens.json")),
        ([0, 1], Some("lib.json")),
    ] {
        let project = tempfile::tempdir().unwrap();
        let root = regpick_core::canonical(project.path()).unwrap();
        install(&root);
        let lock = fs::read(root.join(LOCKFILE)).unwrap();
        let id = planned(&root, &group);
        let ui = Arc::new(Reviewer {
            group: group.to_vec(),
            edit: edit.map(|path| root.join(path)),
            ..Default::default()
        });
        let err = guide(&root, ui.clone());
        assert_eq!(ui.plan.get(), Some(&id), "{err:?}");
        if edit.is_none() {
            assert_eq!(err.code, ErrorCode::UserCancelled);
        } else {
            assert_ne!(err.code, ErrorCode::UserCancelled);
        }
        assert_eq!(fs::read(root.join(LOCKFILE)).unwrap(), lock);
        for file in ["a.ts", "b.ts", "c.ts", "tokens.json"] {
            let expected = if edit == Some(file) {
                "late editor change"
            } else if file == "tokens.json" {
                r#"{"accent":2,"private":"never publish"}"#
            } else {
                "mine"
            };
            assert_eq!(fs::read_to_string(root.join(file)).unwrap(), expected);
        }
        assert!(!root.join(".regpick-journal.json").exists());
        assert!(!root.join(".regpick-lock").exists());
    }
}

#[test]
fn group_indices_must_be_nonempty_unique_increasing_and_current() {
    let project = tempfile::tempdir().unwrap();
    let root = regpick_core::canonical(project.path()).unwrap();
    install(&root);
    let before = fs::read(root.join(LOCKFILE)).unwrap();
    for group in [vec![], vec![0, 0], vec![1, 0], vec![0, 3]] {
        let ui = Arc::new(Reviewer {
            group,
            ..Default::default()
        });
        let err = guide(&root, ui.clone());
        assert_eq!(err.message, "Invalid group of conflicts.");
        assert!(ui.plan.get().is_none());
        assert_eq!(fs::read(root.join(LOCKFILE)).unwrap(), before);
        assert_eq!(fs::read_to_string(root.join("a.ts")).unwrap(), "mine");
        assert!(!root.join(".regpick-journal.json").exists());
    }
}

#[test]
fn component_and_update_picks_must_be_nonempty_unique_and_in_bounds() {
    for picks in [vec![0, 0], vec![], vec![1], vec![usize::MAX]] {
        let project = tempfile::tempdir().unwrap();
        let root = regpick_core::canonical(project.path()).unwrap();
        let ui = Arc::new(Reviewer {
            picks: Some(picks),
            ..Default::default()
        });
        manifest(&root, "new", 1);
        let error = commands::run(&Invocation {
            root: root.clone(),
            command: Command::Add,
            words: vec!["lib.json".into()],
            interactive: true,
            offline: true,
            interface: Some(ui.clone()),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(error.message, "Invalid component selection.");
        assert!(!root.join(LOCKFILE).exists());
        assert!(!root.join("a.ts").exists());
        install(&root);
        let before = fs::read(root.join(LOCKFILE)).unwrap();
        let error = guide(&root, ui.clone());
        assert!(
            matches!(
                error.message.as_str(),
                "Invalid update selection." | "Select at least one update."
            ),
            "{error:?}"
        );
        assert!(ui.plan.get().is_none());
        assert_eq!(fs::read(root.join(LOCKFILE)).unwrap(), before);
        assert_eq!(fs::read_to_string(root.join("a.ts")).unwrap(), "mine");
    }
}
