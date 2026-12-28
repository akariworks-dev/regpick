//! Test-only counterpart of src/__tests__/helpers/interrupt.ts. The same
//! fixture can stop either writer at a completed publication. No CLI flag,
//! environment variable or branch for this protocol exists in a normal build.
use crate::paths::{JOURNAL, LOCKFILE, WRITER};
use serde::Deserialize;
use serde_json::Value;
use std::cell::RefCell;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

thread_local! {
    static STOP: RefCell<Option<Interrupt>> = const { RefCell::new(None) };
}

#[derive(Deserialize)]
struct Request {
    args: Vec<String>,
    interrupt: Option<Interrupt>,
}

#[derive(Deserialize)]
struct Interrupt {
    stop: String,
    action: Action,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Action {
    Effect(Effect),
    CreateJournal { journal: PathBuf },
    EditBase { base: PathBuf, edit: BaseEdit },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Effect {
    Exit,
    ReplaceLock,
    EditJournal,
    EditLockfile,
    #[cfg(unix)]
    #[serde(rename = "SIGINT")]
    Interrupt,
    #[cfg(unix)]
    #[serde(rename = "SIGTERM")]
    Terminate,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum BaseEdit {
    Missing,
    Corrupt,
}

pub(super) fn child(raw: &str) -> ! {
    let Request { args, interrupt } = serde_json::from_str(raw).unwrap();
    STOP.set(interrupt);
    let status = crate::dispatch(args.into_iter().map(Into::into).collect());
    if let Some(missed) = STOP.take() {
        panic!("missed interruption at {}", missed.stop);
    }
    // Exit without a libtest summary so a failed operation has the actual
    // CLI status. The crash action itself exits directly from published().
    if status == ExitCode::SUCCESS {
        std::process::exit(0);
    }
    assert_eq!(status, ExitCode::FAILURE);
    std::process::exit(1)
}

pub(crate) fn published(path: &Path) {
    let Some(interrupt) = STOP.take() else { return };
    let name = path.file_name().unwrap().to_str().unwrap();
    let reached = if name == JOURNAL && path.exists() {
        let journal: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        journal["lastCompletedStep"] == interrupt.stop
    } else {
        name == interrupt.stop
    };
    if !reached {
        STOP.set(Some(interrupt));
        return;
    }
    let root = path.parent().unwrap();
    match interrupt.action {
        // Deliberately leave the writer marker behind (no Drop).
        Action::Effect(Effect::Exit) => std::process::exit(86),
        #[cfg(unix)]
        Action::Effect(action @ (Effect::Interrupt | Effect::Terminate)) => {
            use rustix::process::{Signal, getpid, kill_process};
            use std::time::{Duration, Instant};
            let signal = if matches!(action, Effect::Interrupt) {
                Signal::INT
            } else {
                Signal::TERM
            };
            kill_process(getpid(), signal).unwrap();
            let start = Instant::now();
            while crate::runtime::check().is_ok() {
                assert!(start.elapsed() < Duration::from_secs(3), "missed signal");
                std::thread::yield_now();
            }
            assert!(root.join(WRITER).is_dir());
        }
        Action::Effect(action @ (Effect::EditJournal | Effect::EditLockfile)) => {
            let path = root.join(if matches!(action, Effect::EditJournal) {
                JOURNAL
            } else {
                LOCKFILE
            });
            fs::OpenOptions::new()
                .append(true)
                .open(path)
                .unwrap()
                .write_all(b"\n")
                .unwrap();
        }
        Action::Effect(Effect::ReplaceLock) => {
            let dir = root.join(WRITER);
            let marker = fs::read_dir(&dir)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name();
            fs::rename(&dir, root.join("old-lock")).unwrap();
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join(marker), "replacement").unwrap();
        }
        Action::CreateJournal { journal } => fs::File::create_new(journal)
            .unwrap()
            .write_all(b"pending")
            .unwrap(),
        Action::EditBase { base, edit } => {
            assert!(base.is_file());
            match edit {
                BaseEdit::Missing => fs::remove_file(base).unwrap(),
                BaseEdit::Corrupt => fs::write(base, "damaged").unwrap(),
            }
        }
    }
}
