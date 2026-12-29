//! Stop a child after a real, durable publication. This module and its call
//! site only exist in the test binary. No timers or racing file watches.
use regpick_core::{
    LOCKFILE,
    testing::{JOURNAL, WRITER},
};
use serde_json::{Value, json};
use std::cell::Cell;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

thread_local! {
    static EDIT: Cell<Option<Edit>> = const { Cell::new(None) };
}

type Edit = fn(&Path);

pub(super) fn staged(path: &Path) {
    interrupt::staged(path);
    if path.ends_with(LOCKFILE)
        && let Some(edit) = EDIT.take()
    {
        edit(path.parent().unwrap());
    }
}

mod interrupt;
mod storage;
const HOOKS: regpick_core::testing::Hooks = regpick_core::testing::Hooks {
    staged,
    published: interrupt::published,
    fail_if: interrupt::fail_if,
};

const CASE: &str = "REGPICK_NATIVE_CRASH_TEST";
const NAME: &str = "atomic::failures::recovery_cli";

fn request(step: &str, operation: &str) -> String {
    let command = match operation {
        "add" => "add registry.json pair --overwrite --yes",
        "first" => "add ./registry.json button card --portable --offline --yes",
        "remove" => "remove pair --yes",
        "sdk" => crate::sdk::WRITER,
        "recover" => "init --yes",
        _ => panic!("unexpected test operation"),
    };
    let (action, stop) = step.split_once('@').unwrap_or(("exit", step));
    let interrupt = (step != "finish").then(|| json!({"stop":stop, "action":action}));
    json!({
        "args": command.split_whitespace().collect::<Vec<_>>(),
        "interrupt": interrupt,
    })
    .to_string()
}

fn execute(project: &Path, step: &str, operation: &str, npm: bool) {
    let mut command = if npm {
        let mut cmd = Command::new("node");
        cmd.arg(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../verification/legacy/node_modules/regpick/bin/regpick.js"),
        )
        .args(["init", "--yes"]);
        cmd
    } else {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", NAME, "--nocapture"])
            .env(CASE, request(step, operation));
        cmd
    };
    let tmp = project.parent().unwrap();
    let output = command
        .current_dir(project)
        .env("TMPDIR", tmp)
        .env("TEMP", tmp)
        .env("TMP", tmp)
        .env("REGPICK_CACHE_DIR", tmp.join("cache"))
        .output()
        .unwrap();
    let diagnostic = String::from_utf8_lossy(&output.stderr);
    let status = match step.split_once('@') {
        _ if step == "finish" => 0,
        None => 86,
        Some((action, _)) => {
            let expected = match action {
                "SIGINT" | "SIGTERM" => "Operation cancelled",
                "replaceLock" => "project lock",
                "storageFull" | "directoryFull" => {
                    &std::io::Error::from(std::io::ErrorKind::StorageFull).to_string()
                }
                "denyPublication" => {
                    &std::io::Error::from(std::io::ErrorKind::PermissionDenied).to_string()
                }
                "editJournal" | "editLockfile" => "changed",
                _ => panic!("unknown failure action"),
            };
            assert!(diagnostic.contains(expected), "{diagnostic}");
            1
        }
    };
    assert_eq!(
        output.status.code(),
        Some(status),
        "{operation}/{step} npm={npm}\n{}\n{diagnostic}",
        String::from_utf8_lossy(&output.stdout)
    );
}

fn fixture(tmp: &Path, remove: bool) -> (PathBuf, String) {
    let project = tmp.join("project");
    fs::create_dir(&project).unwrap();
    let path = project.join("replace.ts");
    fs::write(&path, "human").unwrap();
    #[cfg(unix)]
    fs::set_permissions(&path, fs::Permissions::from_mode(0o751)).unwrap();
    let mut components = json!({});
    if remove {
        components["pair"] = json!({
            "name":"pair","source":"registry.json","installedAt":"before",
            "files":[{"path":"replace.ts","hash":regpick_core::hash("human")}],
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
        interrupt::child(&request);
    }
    // Cargo tests are self-contained. CI also installs the pinned legacy
    // package to exercise interoperability in both directions.
    let npm = std::env::var_os("REGPICK_TEST_NPM_RECOVERY").is_some();
    interrupted_sdk_update(npm);
    late_lockfile_edit(npm);
    storage::failed_publications(npm);
    if npm {
        for recover_with_npm in [false, true] {
            first_install(recover_with_npm);
        }
    }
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
            let tmp = regpick_core::canonical(dir.path()).unwrap();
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
                #[cfg(unix)]
                assert_eq!(
                    fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                    0o751
                );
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

/// Drive the same private pipe as the JS SDK and exit between durable
/// publications. A retry may detect the journal but cannot recover it.
fn interrupted_sdk_update(npm: bool) {
    use regpick_core::{Network, Project, ProjectPlan, WriteConsent};
    use std::io::Write;
    use std::process::Stdio;

    for step in [
        "write_journal",
        "replace.ts",
        "create.ts",
        "commit_files",
        LOCKFILE,
        "commit_lockfile",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let tmp = regpick_core::canonical(dir.path()).unwrap();
        let (root, previous) = fixture(&tmp, true);
        let input = json!({"request":{"kind":"update"},"display":{}});
        let project = Project::open(&root, Network::Offline).unwrap();
        let ProjectPlan::Ready { reference, .. } = project
            .plan(serde_json::from_value(input).unwrap())
            .unwrap()
        else {
            panic!("expected a ready update")
        };
        let submission =
            json!({"reference":reference,"consent":{"project":true,"packages":"deny"}});
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME, "--nocapture"])
            .current_dir(&root)
            .env(CASE, request(step, "sdk"))
            .env("TMPDIR", &tmp)
            .env("TEMP", &tmp)
            .env("TMP", &tmp)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut pipe = child.stdin.take().unwrap();
        writeln!(
            pipe,
            "{}",
            json!({"version":1,"cwd":root,"offline":true,"request":submission})
        )
        .unwrap();
        let exit = child.wait_with_output().unwrap();
        drop(pipe);
        assert_eq!(exit.status.code(), Some(86), "{step}: {exit:?}");
        let journal = fs::read(root.join(JOURNAL)).unwrap();
        let retry = project.apply(reference, WriteConsent::ProjectOnly).unwrap();
        assert!(matches!(
            retry,
            regpick_core::ProjectReceipt::RecoveryRequired
        ));
        assert_eq!(fs::read(root.join(JOURNAL)).unwrap(), journal);
        execute(&root, "finish", "recover", npm);
        let committed = step == "commit_lockfile";
        assert_eq!(
            fs::read_to_string(root.join("replace.ts")).unwrap(),
            if committed { "registry" } else { "human" }
        );
        assert_eq!(root.join("create.ts").exists(), committed);
        let restored = fs::read_to_string(root.join(LOCKFILE)).unwrap();
        assert_eq!(restored == previous, !committed);
        // A second admission has no further recovery work to perform.
        regpick_core::testing::recover(&root).unwrap();
        assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), restored);
        assert!(!root.join(JOURNAL).exists() && !root.join(WRITER).exists());
    }
}

/// Once the writer has returned from lockfile publication, an editor save
/// must leave a commit marker. Restoring those exact bytes allows cleanup.
fn late_lockfile_edit(npm: bool) {
    for (operation, existed) in [("add", false), ("add", true), ("remove", true)] {
        let dir = tempfile::tempdir().unwrap();
        let tmp = regpick_core::canonical(dir.path()).unwrap();
        let (root, _) = fixture(&tmp, operation == "remove");
        let lockfile = root.join(LOCKFILE);
        if !existed {
            fs::remove_file(&lockfile).unwrap();
        }
        execute(&root, &format!("editLockfile@{LOCKFILE}"), operation, false);
        let pending = fs::read(root.join(JOURNAL)).unwrap();
        let journal: Value = serde_json::from_slice(&pending).unwrap();
        assert_eq!(journal["lastCompletedStep"], "commit_lockfile");
        let edited = fs::read(&lockfile).unwrap();
        let committed = edited.strip_suffix(b"\n").unwrap();
        assert_eq!(regpick_core::hash(committed), journal["lockfileAfterHash"]);
        assert!(regpick_core::testing::recover(&root).is_err());
        assert_eq!(fs::read(root.join(JOURNAL)).unwrap(), pending);
        assert_eq!(fs::read(&lockfile).unwrap(), edited);
        assert!(!root.join(WRITER).exists());
        fs::write(&lockfile, committed).unwrap();
        execute(&root, "finish", "recover", npm);
        assert_eq!(fs::read(&lockfile).unwrap(), committed);
        assert!(!root.join(JOURNAL).exists());
        if operation == "remove" {
            assert!(!root.join("replace.ts").exists());
        } else {
            assert_eq!(
                fs::read_to_string(root.join("replace.ts")).unwrap(),
                "registry"
            );
            assert_eq!(fs::read_to_string(root.join("create.ts")).unwrap(), "new");
        }
    }
}

// Use the checked-in resource plugin from the packed first-install test.
// The writer here is always Rust. Its two owners share one CSS backup and
// one JSON backup, and the original lockfile is absent.
fn first_install(recover_with_npm: bool) {
    const BUTTON: &str = "export const Button = () => <button>Save</button>;\n";
    const CSS: &str = ":root {\r\n  --spacing: 6px;\r\n}\r\n";
    const JSON: &str = "{\"theme\":{\"spacing\": 6.00}}\r\n";
    let example = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/resource-plugin");
    let mut registry: Value =
        serde_json::from_slice(&fs::read(example.join("registry.json")).unwrap()).unwrap();
    let target = "src/button.tsx";
    registry["items"][0]["files"] = json!([{"target":target, "content":BUTTON}]);
    for (stop, completed) in [
        ("write_journal", "write_journal"),
        ("button.tsx", "write_journal"),
        ("theme.css", "write_journal"),
        ("tokens.json", "write_journal"),
        ("commit_files", "commit_files"),
        (LOCKFILE, "commit_files"),
        ("commit_lockfile", "commit_lockfile"),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let tmp = regpick_core::canonical(temp.path()).unwrap();
        let root = tmp.join("first install");
        fs::create_dir(&root).unwrap();
        for file in ["regpick.config.json", "radius.mjs"] {
            fs::copy(example.join(file), root.join(file)).unwrap();
        }
        let css = root.join("theme.css");
        let tokens = root.join("tokens.json");
        let lockfile = root.join(LOCKFILE);
        fs::write(&css, CSS).unwrap();
        fs::write(&tokens, JSON).unwrap();
        fs::write(root.join("registry.json"), registry.to_string()).unwrap();
        let backups = || {
            fs::read_dir(&tmp)
                .unwrap()
                .filter(|f| {
                    f.as_ref()
                        .unwrap()
                        .path()
                        .extension()
                        .is_some_and(|ext| ext == "bak")
                })
                .count()
        };

        execute(&root, stop, "first", false);
        let pending: Value =
            serde_json::from_slice(&fs::read(root.join(JOURNAL)).unwrap()).unwrap();
        assert_eq!(pending["lastCompletedStep"], completed);
        assert_eq!(pending["lockfileWasAbsent"], true);
        assert_eq!(pending["backups"].as_array().unwrap().len(), 2);
        assert_eq!(backups(), if stop == "write_journal" { 0 } else { 2 });
        assert_eq!(
            lockfile.exists(),
            stop == LOCKFILE || stop == "commit_lockfile"
        );

        execute(&root, "finish", "recover", recover_with_npm);
        assert!(!root.join(JOURNAL).exists() && !root.join(WRITER).exists());
        assert_eq!(backups(), 0);
        let hash = regpick_core::hash(BUTTON);
        let original = root.join(regpick_core::testing::BASES).join(&hash);
        assert_eq!(fs::read_to_string(original).unwrap(), BUTTON);
        if completed != "commit_lockfile" {
            assert!(!root.join(target).exists() && !lockfile.exists());
            assert_eq!(fs::read_to_string(&css).unwrap(), CSS);
            assert_eq!(fs::read_to_string(&tokens).unwrap(), JSON);
            execute(&root, "finish", "first", false);
        }
        assert_eq!(fs::read_to_string(root.join(target)).unwrap(), BUTTON);
        let bytes = fs::read(&lockfile).unwrap();
        let state: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(state["components"]["button"]["files"][0]["hash"], hash);
        for name in ["button", "card"] {
            let item = &state["components"][name];
            assert_eq!(item["cssVariables"][0]["value"], "8px");
            assert_eq!(item["jsonProperties"][0]["value"], 8);
        }
        let installed = [fs::read(&css).unwrap(), fs::read(&tokens).unwrap()];
        execute(&root, "finish", "recover", recover_with_npm);
        assert_eq!(fs::read(&lockfile).unwrap(), bytes);
        assert_eq!(
            [fs::read(css).unwrap(), fs::read(tokens).unwrap()],
            installed
        );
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
    let err = regpick_core::testing::with_hooks(HOOKS, || crate::run(&args))
        .err()
        .expect("drift must prevent publication");
    assert!(EDIT.take().is_none(), "missed publication: {err}");
    assert!(!root.join(WRITER).exists());
    err
}

#[test]
fn portable_originals_are_rechecked_when_the_lockfile_is_staged() {
    fn original(root: &Path) -> PathBuf {
        root.join(regpick_core::testing::BASES)
            .join(regpick_core::hash("registry"))
    }
    let dir = tempfile::tempdir().unwrap();
    let (root, previous) = fixture(&regpick_core::canonical(dir.path()).unwrap(), false);
    let add = "add registry.json pair --overwrite --portable";
    let err = run_with_edit(&root, add, |p| fs::remove_file(original(p)).unwrap());
    assert!(
        err.message.contains("Missing portable base for replace.ts"),
        "{err}"
    );
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert!(root.join(JOURNAL).is_file());
    regpick_core::testing::recover(&root).unwrap();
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
fn a_modified_staged_lockfile_never_becomes_the_commit_point() {
    let dir = tempfile::tempdir().unwrap();
    let (root, previous) = fixture(&regpick_core::canonical(dir.path()).unwrap(), false);
    let err = run_with_edit(&root, "add registry.json pair --overwrite", |root| {
        let temp = fs::read_dir(root)
            .unwrap()
            .map(|f| f.unwrap().path())
            .find(|p| p.extension().is_some_and(|ext| ext == "tmp"))
            .unwrap();
        fs::write(temp, "unreviewed").unwrap();
    });
    assert!(err.message.contains("Temporary file changed"), "{err}");
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert_eq!(
        fs::read_to_string(root.join("replace.ts")).unwrap(),
        "registry"
    );
    assert!(root.join(JOURNAL).is_file());

    for _ in 0..2 {
        regpick_core::testing::recover(&root).unwrap();
        assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
        assert_eq!(
            fs::read_to_string(root.join("replace.ts")).unwrap(),
            "human"
        );
        assert!(!root.join("create.ts").exists());
        assert!(!root.join(JOURNAL).exists() && !root.join(WRITER).exists());
    }
}

#[test]
fn never_claim_or_rollback_a_late_editor_save() {
    let dir = tempfile::tempdir().unwrap();
    let (root, previous) = fixture(&regpick_core::canonical(dir.path()).unwrap(), false);
    let err = run_with_edit(&root, "add registry.json pair --overwrite", |p| {
        fs::write(p.join("create.ts"), "editor").unwrap()
    });
    assert!(
        err.message.contains("Target changed while writing"),
        "{err}"
    );
    assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), previous);
    assert!(regpick_core::testing::recover(&root).is_err());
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

#[test]
fn signals_and_replaced_ownership_stop_apply_and_rollback_at_the_next_boundary() {
    for operation in ["add", "remove"] {
        let actions = if cfg!(unix) {
            &[
                "SIGINT",
                "SIGTERM",
                "replaceLock",
                "editJournal",
                "editLockfile",
            ][..]
        } else {
            &["replaceLock", "editJournal", "editLockfile"][..]
        };
        for &action in actions {
            for recovering in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let (root, original) = fixture(
                    &regpick_core::canonical(dir.path()).unwrap(),
                    operation == "remove",
                );
                if recovering {
                    execute(&root, "commit_files", operation, false);
                }
                let stop = format!("{action}@replace.ts");
                execute(
                    &root,
                    &stop,
                    if recovering { "recover" } else { operation },
                    false,
                );
                let writer = root.join(WRITER);
                let journal = root.join(JOURNAL);
                assert!(journal.is_file());
                assert_eq!(
                    root.join("create.ts").exists(),
                    recovering && operation == "add",
                    "{action}/{operation}/recover={recovering}"
                );
                if action == "replaceLock" {
                    let marker = fs::read_dir(writer)
                        .unwrap()
                        .next()
                        .unwrap()
                        .unwrap()
                        .path();
                    assert_eq!(fs::read_to_string(marker).unwrap(), "replacement");
                    continue;
                }
                assert!(!writer.exists());
                if action == "editJournal" || action == "editLockfile" {
                    let changed = if action == "editJournal" {
                        journal
                    } else {
                        root.join(LOCKFILE)
                    };
                    let bytes = fs::read(changed).unwrap();
                    assert!(bytes.ends_with(b"\n"));
                    continue;
                }
                execute(&root, "finish", "recover", false);
                assert_eq!(fs::read_to_string(root.join(LOCKFILE)).unwrap(), original);
                assert_eq!(
                    fs::read_to_string(root.join("replace.ts")).unwrap(),
                    "human"
                );
                assert!(!root.join("create.ts").exists());
                assert!(!journal.exists());
            }
        }
    }
}
