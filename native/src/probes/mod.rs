//! Test target only. The bounded models consume observations of production
//! decisions and real I/O. No test hooks are exposed by the library or CLI.
use crate::plan::remove::probes as ownership;
mod session;
mod transaction;
use crate::error::Result;
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(tag = "probe", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Ownership,
    Merge {
        base: String,
        local: String,
        incoming: String,
    },
    Phases,
    Backups {
        root: PathBuf,
    },
    Recover {
        root: PathBuf,
    },
    Session,
}

fn execute(request: Request) -> Result<Value> {
    match request {
        Request::Ownership => Ok(ownership::observe()),
        Request::Merge {
            base,
            local,
            incoming,
        } => {
            let analysis = regpick_merge::analyze(&base, &local, &incoming, false)
                .expect("bounded merge fixtures must finish");
            Ok(match analysis.result {
                Ok(content) => json!({"content": content}),
                Err(kind) => json!({"issue": crate::merge::Issue::Text(kind).name()}),
            })
        }
        Request::Backups { root } => transaction::backups(root),
        Request::Phases => Ok(transaction::phases()),
        Request::Recover { root } => transaction::recover(root),
        Request::Session => Ok(session::observe()),
    }
}

#[test]
#[ignore = "subprocess for verification/run.mjs"]
fn observe() {
    let path = std::env::var_os("REGPICK_TEST_REPLY").expect("missing probe destination");
    let request = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let reply = match execute(request) {
        Ok(value) => json!({"value": value}),
        Err(error) => json!({"error": error}),
    };
    fs::write(path, serde_json::to_vec(&reply).unwrap()).unwrap();
}
