//! Project operations share the CLI planner while keeping decisions and
//! write authority separate from the presentation returned to JavaScript.
mod contract;
mod draft;
mod files;

use super::installation::Prepared;
use super::preview;
use super::request::{Mode, Request};
use super::session::Session;
use crate::cli::Args;
use crate::error::{Error, Result};
pub(crate) use contract::{Operation, Plan};
use draft::Draft;
use files::Files;
use serde_json::{Value, json};
use std::path::PathBuf;

fn installation<'a>(args: &'a Args, op: &Operation) -> Result<Request<'a>> {
    let mut request = Request::parse(args)?;
    if let Some(save) = op.save_base() {
        request.save_base = save;
    }
    Ok(request)
}

pub(crate) fn conflicts(root: PathBuf, offline: bool, op: Operation) -> Result<Value> {
    let args = op.query(&Default::default()).arguments(root, offline);
    let mut request = installation(&args, &op)?;
    request.mode = Mode::Conflicts;
    let session = Session::load(&request)?;
    let remaining = files::remaining(&request, &session)?;
    let draft = (!remaining.is_empty())
        .then(|| Draft::capture(&op, &request, &session).response(&op, &session, remaining));
    let plan = Prepared::build(session, &request)?;
    let mut report = preview::conflicts(&request, &plan);
    let object = report.as_object_mut().expect("conflict report");
    for key in ["schemaVersion", "command", "operation"] {
        object.swap_remove(key);
    }
    report["version"] = 1.into();
    if let Some(draft) = draft {
        report["draft"] = draft;
    }
    Ok(report)
}

pub(crate) fn read(root: PathBuf, offline: bool, input: Plan) -> Result<Value> {
    let op = &input.request;
    let args = op.query(&input.display).arguments(root, offline);
    let request = installation(&args, op)?;
    let mut session = Session::load(&request)?;
    let mut files = Files::new(&session, request.kind)?;
    let mut draft =
        (!files.empty() || input.resume.is_some()).then(|| Draft::capture(op, &request, &session));
    for answer in &input.answers {
        if !files.restore(&mut session, request.kind, answer)? {
            return Ok(json!({"status":"stale"}));
        }
    }
    if let Some(resume) = input.resume {
        if draft.as_mut().expect("replayed draft").id(&session) != resume.draft_id {
            return Ok(json!({"status":"stale"}));
        }
        for selection in &resume.answers {
            if !files.answer(&mut session, request.kind, selection)? {
                return Err(Error::validation(
                    "Unknown, duplicate or inactive conflict answer.",
                ));
            }
        }
    }
    files.finish(&mut session)?;
    let remaining = files::remaining(&request, &session)?;
    if !remaining.is_empty() {
        return Ok(draft
            .expect("file questions")
            .response(op, &session, remaining));
    }
    drop(draft);
    let plan = Prepared::reviewed(session, &request)?;
    let view = preview::preview(&request, &plan)?;
    let Some(id) = plan.id else {
        return Ok(json!({"status":"unchanged","view":view}));
    };
    let mut result = json!({"status":"ready","execution":plan.execution,
        "ref":{"version":1,"request":op,"answers":plan.session.decisions,"planId":hex::encode(id)}});
    result["view"] = view;
    Ok(result)
}
