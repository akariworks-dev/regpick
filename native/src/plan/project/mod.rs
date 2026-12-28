//! Project operations share the CLI planner while keeping decisions and
//! write authority separate from the presentation returned to JavaScript.
mod contract;
mod draft;
mod files;

use super::installation::Prepared;
use super::preview;
use super::request::{Mode, Request};
use super::session::Session;
use super::{approval, remove::RemovalPlan, track};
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
    if matches!(op, Operation::Track { .. } | Operation::Remove { .. }) {
        return Err(Error::validation("Expected add or update."));
    }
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

fn metadata_plan(args: &Args, op: &Operation) -> Result<Value> {
    let (id, view) = if matches!(op, Operation::Track { .. }) {
        let request = Request::parse(args)?;
        let mut evidence = approval::Tracking::default();
        let track::TrackingPlan { report, ready } = track::prepare(&request, |session| {
            evidence.capture(session, args.has("from"))
        })?;
        let Some(verified) = ready else {
            let status = if report["status"] == "unverified" {
                "blocked"
            } else {
                "unchanged"
            };
            return Ok(json!({"status":status,"view":report}));
        };
        (evidence.id(&args.root, op, &report, &verified), report)
    } else {
        let filter = crate::selection::Filter {
            registry: args.value("registry"),
            names: &args.words,
            exclude: &[],
        };
        let plan = RemovalPlan::prepare(&args.root, &filter)?;
        (approval::removal(&args.root, op, &plan), plan.report())
    };
    let mut result = json!({"status":"ready","execution":{"kind":"none","commands":[]},
        "ref":{"version":1,"request":op,"answers":[],"planId":hex::encode(id)}});
    result["view"] = view;
    Ok(result)
}

pub(crate) fn read(root: PathBuf, offline: bool, input: Plan) -> Result<Value> {
    let op = &input.request;
    let args = op.query(&input.display).arguments(root, offline);
    if matches!(op, Operation::Track { .. } | Operation::Remove { .. }) {
        if !input.answers.is_empty() || input.resume.is_some() {
            return Err(Error::validation(
                "Tracking and removal cannot accept file answers.",
            ));
        }
        return metadata_plan(&args, op);
    }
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
