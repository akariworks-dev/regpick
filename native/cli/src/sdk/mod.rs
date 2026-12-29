//! One isolated SDK request per process. The parent writes a single JSON
//! line, keeps the pipe open and closes it to cancel (including on Windows).
//! Only the final result goes to stdout. No user arguments enter the CLI.
pub mod plugin;
pub mod review;
use crate::error::{Error, Result};
use crate::{output, runtime};
use regpick_core::extensions::Extensions;
use regpick_core::{
    ConflictRequest, Network, Plan, Project, ProjectReference, Query, WriteConsent,
};
use serde::de::{self, DeserializeOwned, MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, IsTerminal, Read as _};
use std::path::PathBuf;
use std::process::ExitCode;

pub const READER: &str = "--regpick-project-read-v1";
pub const WRITER: &str = "--regpick-project-write-v1";
const VERSION: u8 = 1;

#[derive(Serialize)]
struct Reply<T> {
    version: u8,
    #[serde(flatten)]
    outcome: Outcome<T>,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome<T> {
    Value(T),
    Error(Error),
}

fn respond<T: Serialize>(result: Result<T>) -> ExitCode {
    output::json(&Reply {
        version: VERSION,
        outcome: match result {
            Ok(value) => Outcome::Value(value),
            Err(error) => Outcome::Error(error),
        },
    });
    output::finish(ExitCode::SUCCESS)
}

// Derived structs also accept positional arrays. Require named fields on
// the envelopes, requests and grants. Forward the map directly so duplicate
// fields still reach Serde's duplicate check.
fn object<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<T, D::Error> {
    struct Named<T>(std::marker::PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for Named<T> {
        type Value = T;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a JSON object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> std::result::Result<T, M::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }

    d.deserialize_map(Named(std::marker::PhantomData))
}

fn packet<'de, T: Deserialize<'de>, R: serde_json::de::Read<'de>>(
    mut d: serde_json::Deserializer<R>,
) -> serde_json::Result<T> {
    let value = object(&mut d)?;
    d.end()?;
    Ok(value)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, bound(deserialize = "T: Deserialize<'de>"))]
struct Envelope<T> {
    version: u8,
    cwd: PathBuf,
    offline: bool,
    #[serde(deserialize_with = "object")]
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
    Query(#[serde(deserialize_with = "object")] Query),
    Plan(#[serde(deserialize_with = "object")] Plan),
    Conflicts(#[serde(deserialize_with = "object")] ConflictRequest),
}

#[derive(Serialize)]
#[serde(untagged)]
enum ReadResult {
    Plan(regpick_core::ProjectPlan),
    Conflicts(regpick_core::ConflictReview),
    Report(Value),
}

fn execute(project: &Project, request: Request) -> Result<ReadResult> {
    match request {
        Request::Plan(plan) => project.plan(plan).map(ReadResult::Plan),
        Request::Conflicts(op) => project.conflicts(op).map(ReadResult::Conflicts),
        Request::Query(query) => project.query(query).map(ReadResult::Report),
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
    let message: Envelope<T> =
        packet(serde_json::Deserializer::from_slice(&line)).map_err(|_| invalid())?;
    if message.version != VERSION || !message.cwd.is_absolute() {
        return Err(invalid());
    }
    // A disconnected parent withdraws permission to continue the operation.
    // The usual runtime cancellation path also stops and reaps children.
    let signal = runtime::Cancellation::current();
    std::thread::Builder::new()
        .name("regpick-sdk-cancellation".into())
        .spawn(move || {
            let mut byte = [0];
            let _ = io::stdin().lock().read(&mut byte);
            signal.cancel();
        })?;
    Ok(message)
}

pub fn read() -> ExitCode {
    serve(execute)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Write {
    #[serde(deserialize_with = "object")]
    reference: ProjectReference,
    #[serde(deserialize_with = "consent")]
    consent: WriteConsent,
}

fn consent<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<WriteConsent, D::Error> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Consent {
        project: bool,
        packages: String,
    }

    let consent: Consent = object(d)?;
    match (consent.project, consent.packages.as_str()) {
        (true, "deny") => Ok(WriteConsent::ProjectOnly),
        (true, "allow") => Ok(WriteConsent::ProjectAndPackages),
        _ => Err(de::Error::custom("Invalid write consent.")),
    }
}

pub fn write() -> ExitCode {
    serve(|project, input: Write| project.apply(input.reference, input.consent))
}

fn serve<T: DeserializeOwned, R: Serialize>(
    run: impl FnOnce(&Project, T) -> Result<R>,
) -> ExitCode {
    let result = crate::install_signals()
        .and_then(|_| receive())
        .and_then(|m| {
            let network = if m.offline {
                Network::Offline
            } else {
                Network::Online
            };
            let project =
                Project::open(m.cwd, network)?.with_extensions(Extensions::new(crate::host::start));
            run(&project, m.request)
        });
    respond(result)
}

/// Pure calls carry no project context or authority, and terminate at EOF.
fn pure<T: DeserializeOwned>(execute: fn(T) -> Result<Value>) -> ExitCode {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, bound(deserialize = "T: Deserialize<'de>"))]
    struct Input<T> {
        version: u8,
        #[serde(deserialize_with = "object")]
        request: T,
    }
    let invalid = || Error::validation("Expected a complete v1 data request on a pipe.");
    let input = || {
        if io::stdin().is_terminal() {
            return Err(invalid());
        }
        let input: Input<T> = packet(serde_json::Deserializer::from_reader(io::stdin().lock()))
            .map_err(|_| invalid())?;
        if input.version != VERSION {
            return Err(invalid());
        }
        execute(input.request)
    };
    respond(input())
}
