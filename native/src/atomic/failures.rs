//! Stop a child after a real, durable publication. This module and its call
//! site only exist in the Unix test binary. No timers or racing file watches.
use crate::paths::{JOURNAL, LOCKFILE, WRITER};
use serde_json::{Value, json};
use std::cell::{Cell, OnceCell};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

thread_local! {
    static STOP: OnceCell<String> = const { OnceCell::new() };
    static EDIT: Cell<Option<Edit>> = const { Cell::new(None) };
}

type Edit = fn(&Path);

pub(super) fn staged(path: &Path) {
    if path.ends_with(LOCKFILE)
        && let Some(edit) = EDIT.take()
    {
        edit(path.parent().unwrap());
    }
}

pub(super) fn published(path: &Path) {
    STOP.with(|cell| {
        let Some(stop) = cell.get() else { return };
        let name = path.file_name().unwrap().to_str().unwrap();
        let reached = if name == JOURNAL && path.exists() {
            let journal: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            journal["lastCompletedStep"] == *stop
        } else {
            name == stop
        };
        if reached {
            // Deliberately leave the writer marker behind (no Drop).
            std::process::exit(86);
        }
    });
}

const CASE: &str = "REGPICK_NATIVE_CRASH_TEST";
const NAME: &str = "atomic::failures::recovery_cli";

fn child(request: &str) {
    let (step, operation) = request.split_once(':').unwrap();
    let command = match operation {
        "add" => "add registry.json pair --overwrite --yes",
        "remove" => "remove pair --yes",
        "recover" => "init --yes",
        _ => panic!("unexpected test operation"),
    };
    STOP.with(|cell| cell.set(step.into()).unwrap());
    let args = command
        .split_whitespace()
        .map(String::from)
        .collect::<Vec<_>>();
    let outcome = crate::run(&args).unwrap();
    assert!(matches!(
        outcome.verdict,
        crate::cli::verdict::Verdict::Success
    ));
    assert_eq!(step, "finish", "missed {step}");
}

fn execute(project: &Path, step: &str, operation: &str, npm: bool) {
    let mut command = if npm {
        let mut cmd = Command::new("node");
        cmd.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../bin/regpick.js"))
            .args(["init", "--yes"]);
        cmd
    } else {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", NAME, "--nocapture"])
            .env(CASE, format!("{step}:{operation}"));
        cmd
    };
    let tmp = project.parent().unwrap();
    let output = command
        .current_dir(project)
        .env("TMPDIR", tmp)
        .env("REGPICK_CACHE_DIR", tmp.join("cache"))
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(if step == "finish" { 0 } else { 86 }),
        "{operation}/{step} npm={npm}\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn fixture(tmp: &Path, remove: bool) -> (PathBuf, String) {
    let project = tmp.join("project");
    fs::create_dir(&project).unwrap();
    let path = project.join("replace.ts");
    fs::write(&path, "human").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o751)).unwrap();
    let mut components = json!({});
    if remove {
        components["pair"] = json!({
            "name":"pair","source":"registry.json","installedAt":"before",
            "files":[{"path":"replace.ts","hash":crate::hash::hash("human")}],
        });
    }
    let previous =
        format!("{{\r\n\t\"lockfileVersion\":5,\"components\":{components},\"extra\":42\r\n}}\r\n");
    fs::write(project.join(LOCKFILE), &previous).unwrap();
    let manifest = json!({"name":"pair","files":[
        {"target":"replace.ts","content":"registry"},
        {"target":"create.ts","content":"new"}
    ]});
    fs::write(project.join("registry.json"), manifest.to_string()).unwrap();
    (project, previous)
}

#[test]
fn recovery_cli() {
    if let Ok(request) = std::env::var(CASE) {
        child(&request);
        return;
    }
    // Cargo tests are self-contained. CI repeats this test after building
    // the npm package to exercise the other recovery implementation too.
    let npm = std::env::var_os("REGPICK_TEST_NPM_RECOVERY").is_some();
    for op in ["add", "remove"] {
        let remove = op == "remove";
        for step in [
            "write_journal",
            "replace.ts",
            "create.ts",
            "commit_files",
            LOCKFILE,
            "commit_lockfile",
        ] {
            if remove && step == "create.ts" {
                continue;
            }
            let dir = tempfile::tempdir().unwrap();
            let tmp = dir.path().canonicalize().unwrap();
            let (root, previous) = fixture(&tmp, remove);
            execute(&root, step, op, false);
            assert!(root.join(JOURNAL).is_file() && root.join(WRITER).is_dir());
            execute(&root, "finish", "recover", npm);
            let committed = step == "commit_lockfile";
            let file = root.join("replace.ts");
            if committed && remove {
                assert!(!file.exists());
            } else {
                assert_eq!(
                    fs::read_to_string(&file).unwrap(),
                    if committed { "registry" } else { "human" }
                );
                assert_eq!(super::mode(&fs::metadata(&file).unwrap()), 0o751);
            }
            assert_eq!(root.join("create.ts").exists(), committed && !remove);
            if !committed {
                assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
            }
            assert!(!root.join(JOURNAL).exists() && !root.join(WRITER).exists());
            assert!(
                !fs::read_dir(&tmp).unwrap().any(|e| e
                    .unwrap()
                    .path()
                    .extension()
                    .is_some_and(|x| x == "bak"))
            );
        }
    }
}

fn run_with_edit(root: &Path, operation: &str, edit: Edit) -> crate::error::Error {
    let mut args = operation
        .split_whitespace()
        .map(String::from)
        .collect::<Vec<_>>();
    args.extend([
        "--cwd".into(),
        root.to_str().unwrap().into(),
        "--yes".into(),
    ]);
    EDIT.set(Some(edit));
    let err = crate::run(&args)
        .err()
        .expect("drift must prevent publication");
    assert!(EDIT.take().is_none(), "missed publication: {err}");
    assert!(!root.join(WRITER).exists());
    err
}

#[test]
fn portable_originals_are_rechecked_when_the_lockfile_is_staged() {
    fn original(root: &Path) -> PathBuf {
        root.join(crate::paths::BASES)
            .join(crate::hash::hash("registry"))
    }
    let dir = tempfile::tempdir().unwrap();
    let (root, previous) = fixture(&dir.path().canonicalize().unwrap(), false);
    let add = "add registry.json pair --overwrite --portable";
    let err = run_with_edit(&root, add, |p| fs::remove_file(original(p)).unwrap());
    assert!(
        err.message.contains("Missing portable base for replace.ts"),
        "{err}"
    );
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert!(root.join(JOURNAL).is_file());
    drop(crate::transaction::begin(&root, false).unwrap());
    assert_eq!(
        fs::read_to_string(root.join("replace.ts")).unwrap(),
        "human"
    );
    assert!(!root.join("create.ts").exists());

    fs::write(root.join("replace.ts"), "registry").unwrap();
    fs::write(root.join("create.ts"), "new").unwrap();
    let track = "track registry.json pair --portable";
    let err = run_with_edit(&root, track, |p| fs::write(original(p), "changed").unwrap());
    assert!(err.message.contains("Cannot verify portable base"), "{err}");
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert!(!root.join(JOURNAL).exists());
}

#[test]
fn never_claim_or_rollback_a_late_editor_save() {
    let dir = tempfile::tempdir().unwrap();
    let (root, previous) = fixture(&dir.path().canonicalize().unwrap(), false);
    let err = run_with_edit(&root, "add registry.json pair --overwrite", |p| {
        fs::write(p.join("create.ts"), "editor").unwrap()
    });
    assert!(
        err.message.contains("Target changed while writing"),
        "{err}"
    );
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert!(crate::transaction::begin(&root, false).is_err());
    assert_eq!(
        fs::read_to_string(root.join("replace.ts")).unwrap(),
        "registry"
    );
    assert_eq!(
        fs::read_to_string(root.join("create.ts")).unwrap(),
        "editor"
    );
    assert!(root.join(JOURNAL).is_file());
}
