//! One isolated SDK request per process. The parent writes a single JSON
//! line, keeps the pipe open and closes it to cancel (including on Windows).
//! Only the final result goes to stdout. No user arguments enter the CLI.
use crate::cli;
use crate::error::{Error, Result};
use crate::invocation::project::{Query, Read};
use crate::{inspect, output, paths, plan, registry, runtime};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::io::{self, BufRead, IsTerminal, Read as _};
use std::path::PathBuf;
use std::process::ExitCode;

pub const READER: &str = "--regpick-project-read-v1";
pub const WRITER: &str = "--regpick-project-write-v1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope<T> {
    cwd: PathBuf,
    offline: bool,
    request: T,
}

#[derive(Deserialize)]
#[serde(
    tag = "method",
    content = "input",
    rename_all = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Query(Query),
    Plan(plan::project::Plan),
    Conflicts(plan::project::Operation),
}

fn execute(root: PathBuf, offline: bool, request: Request) -> Result<Value> {
    match request {
        Request::Plan(plan) => plan::project::read(root, offline, plan),
        Request::Conflicts(op) => plan::project::conflicts(root, offline, op),
        Request::Query(query) => {
            let command = query.command;
            let args = query.arguments(root, offline);
            match command {
                Read::Status | Read::Doctor => inspect::inspect(&args),
                Read::List => registry::list(&args),
                Read::Validate => registry::validate::validate(&args),
                Read::Track => plan::track::run(&args),
                Read::Remove => cli::remove(&args),
                Read::Add | Read::Update => plan::workflow::run(&args),
            }
        }
    }
}

fn receive<T: DeserializeOwned>() -> Result<Envelope<T>> {
    let invalid = || Error::validation("Expected a complete SDK request on a pipe.");
    if io::stdin().is_terminal() {
        return Err(invalid());
    }
    let mut line = Vec::new();
    io::stdin().lock().read_until(b'\n', &mut line)?;
    if line.last() != Some(&b'\n') {
        return Err(invalid());
    }
    let mut message: Envelope<T> = serde_json::from_slice(&line).map_err(|_| invalid())?;
    if !message.cwd.is_absolute() {
        return Err(invalid());
    }
    message.cwd = paths::canonical(&message.cwd)?;
    if !message.cwd.is_dir() {
        return Err(Error::validation("Expected a project directory."));
    }
    // A disconnected parent withdraws permission to continue the operation.
    // The usual runtime cancellation path also stops and reaps children.
    std::thread::Builder::new()
        .name("regpick-sdk-cancellation".into())
        .spawn(|| {
            let mut byte = [0];
            let _ = io::stdin().lock().read(&mut byte);
            runtime::interrupt();
        })?;
    Ok(message)
}

pub fn read() -> ExitCode {
    serve(execute)
}

pub fn write() -> ExitCode {
    serve(plan::project::write)
}

fn serve<T: DeserializeOwned>(run: impl FnOnce(PathBuf, bool, T) -> Result<Value>) -> ExitCode {
    let result = runtime::install()
        .and_then(|_| receive())
        .and_then(|m| run(m.cwd, m.offline, m.request));
    let reply = result.unwrap_or_else(|e| e.report());
    output::json(&reply);
    output::finish(ExitCode::SUCCESS)
}
