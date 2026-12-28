//! Project operations share the CLI planner while keeping decisions and
//! write authority separate from the presentation returned to JavaScript.
mod contract;
mod draft;
mod files;
mod members;
mod writer;
use members::Members;
use writer::Approval;
pub(crate) use writer::write;

fn inactive() -> Error {
    Error::validation("Unknown, duplicate or inactive conflict answer.")
}

fn stale() -> Value {
    json!({"status":"stale"})
}

use super::installation::Prepared;
use super::preview;
use super::request::{Mode, Request};
use super::session::Session;
use super::{approval, remove::RemovalPlan, track};
use crate::error::{Error, Result};
use crate::invocation::Invocation;
pub(crate) use contract::{Operation, Plan};
use draft::Draft;
use files::Files;
use serde_json::{Value, json};
use std::path::PathBuf;

fn installation<'a>(args: &'a Invocation, op: &Operation) -> Result<Request<'a>> {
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
    let documents = op.review_documents() && remaining.is_empty();
    let draft = (!remaining.is_empty() || (documents && Prepared::has_documents(&session)))
        .then(|| Draft::capture(&op, &request, &session));
    let plan = Prepared::build(session, &request)?;
    let mut report = preview::conflicts(&request, &plan);
    let object = report.as_object_mut().expect("conflict report");
    for key in ["schemaVersion", "command", "operation"] {
        object.swap_remove(key);
    }
    report["version"] = 1.into();
    if let Some(draft) = draft {
        let members = if documents {
            plan.documents.questions.iter().collect::<Vec<_>>()
        } else {
            vec![]
        };
        if !remaining.is_empty() || !members.is_empty() {
            report["draft"] = draft.response(&op, &plan.session, remaining, &members);
        }
    }
    Ok(report)
}

fn metadata_plan(
    args: &Invocation,
    op: &Operation,
    writer: Option<&Approval<'_>>,
) -> Result<Value> {
    let (id, view) = if matches!(op, Operation::Track { .. }) {
        let request = Request::parse(args)?;
        let mut evidence = approval::Tracking::default();
        let track::TrackingPlan { report, ready } = track::prepare(&request, |session| {
            evidence.capture(session, args.from.is_some())
        })?;
        let Some(verified) = ready else {
            if writer.is_some() {
                return Ok(stale());
            }
            let status = if report["status"] == "unverified" {
                "blocked"
            } else {
                "unchanged"
            };
            return Ok(json!({"status":status,"view":report}));
        };
        let id = evidence.id(&args.root, op, &report, &verified);
        if let Some(writer) = writer {
            return writer.commit(Some(id), &crate::packages::Execution::None, |lock, _| {
                verified.commit(lock)
            });
        }
        (id, report)
    } else {
        let filter = crate::selection::Filter {
            registry: args.registry.as_deref(),
            names: &args.words,
            exclude: &[],
        };
        let plan = RemovalPlan::prepare(&args.root, &filter)?;
        let id = approval::removal(&args.root, op, &plan);
        if let Some(writer) = writer {
            return writer.commit(Some(id), &crate::packages::Execution::None, |lock, _| {
                plan.commit(lock)
            });
        }
        (id, plan.report())
    };
    let mut result = json!({"status":"ready","execution":{"kind":"none","commands":[]},
        "ref":{"version":1,"request":op,"answers":[],"planId":hex::encode(id)}});
    result["view"] = view;
    Ok(result)
}

pub(crate) fn read(root: PathBuf, offline: bool, input: Plan) -> Result<Value> {
    evaluate(root, offline, input, None)
}

fn evaluate(
    root: PathBuf,
    offline: bool,
    input: Plan,
    writer: Option<&Approval<'_>>,
) -> Result<Value> {
    let op = &input.request;
    let args = op.query(&input.display).arguments(root, offline);
    if matches!(op, Operation::Track { .. } | Operation::Remove { .. }) {
        if !input.answers.is_empty() || input.resume.is_some() {
            return Err(Error::validation(
                "Tracking and removal cannot accept file answers.",
            ));
        }
        return metadata_plan(&args, op, writer);
    }
    let mut request = installation(&args, op)?;
    if writer.is_some() {
        request.mode = Mode::Apply;
    }
    let mut session = Session::load(&request)?;
    let mut files = Files::new(&session, request.kind)?;
    let documents = op.review_documents();
    let mut resume = input.resume;
    let mut draft = (writer.is_none()
        && (!files.empty() || (documents && Prepared::has_documents(&session))))
    .then(|| Draft::capture(op, &request, &session));
    // Restore only the file prefix here. Document questions are computed
    // from the surviving owners once the last file has been resolved.
    let mut prior = input.answers.as_slice();
    while let Some((decision, tail)) = prior.split_first() {
        if !files.restore(&mut session, request.kind, decision)? {
            break;
        }
        prior = tail;
    }
    if !files.empty() {
        if writer.is_some() || !prior.is_empty() {
            return Ok(stale());
        }
        if let Some(input) = resume.take() {
            if draft.as_mut().expect("file draft").id(&session, &[]) != input.draft_id {
                return Ok(stale());
            }
            for selection in &input.answers {
                if !files.answer(&mut session, request.kind, selection)? {
                    return Err(inactive());
                }
            }
        }
    }
    files.finish(&mut session)?;
    let remaining = files::remaining(&request, &session)?;
    if !remaining.is_empty() {
        return Ok(draft
            .expect("file draft")
            .response(op, &session, remaining, &[]));
    }
    let mut members = Members::default();
    if documents {
        if !members.restore(&args.root, &mut session, prior)? {
            return Ok(stale());
        }
        if let Some(input) = resume {
            let Some(draft) = draft.as_mut() else {
                return Ok(stale());
            };
            if draft.id(&session, &members.remaining()) != input.draft_id {
                return Ok(stale());
            }
            for selection in &input.answers {
                members.answer(&mut session, selection)?;
            }
            members.load(&args.root, &session)?;
        }
        let pending = members.remaining();
        if !pending.is_empty() {
            if writer.is_some() {
                return Ok(stale());
            }
            return Ok(draft
                .expect("document draft")
                .response(op, &session, vec![], &pending));
        }
    } else if !prior.is_empty() || resume.is_some() {
        return Ok(stale());
    }
    drop(draft);
    let plan = Prepared::reviewed(session, &request, &members.answers)?;
    if let Some(writer) = writer {
        return writer.commit(plan.id, &plan.execution, |lock, permission| {
            plan.apply(&request, lock, permission)
        });
    }
    let view = preview::preview(&request, &plan)?;
    let Some(id) = plan.id else {
        return Ok(json!({"status":"unchanged","view":view}));
    };
    let mut result = json!({"status":"ready","execution":plan.execution,
        "ref":{"version":1,"request":op,"answers":plan.session.decisions,"planId":hex::encode(id)}});
    result["view"] = view;
    Ok(result)
}
