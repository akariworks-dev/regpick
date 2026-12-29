//! Project operations share the CLI planner while keeping decisions and
//! write authority separate from the presentation returned to JavaScript.
mod contract;
mod draft;
mod files;
mod members;
mod operation;
mod writer;
use super::installation::Prepared;
use super::preview;
use super::request::{Mode, Request};
use super::session::Session;
use super::{approval, remove::RemovalPlan, track};
use crate::error::{Error, Result};
use crate::invocation::Invocation;
use crate::invocation::project::Project;
use crate::packages::Execution;
pub use contract::{
    Decision, Plan, ProjectDraft, ProjectPlan, ProjectReference, Replay, Selection,
};
use draft::Draft;
use files::Files;
use members::Members;
pub use operation::{Add, Operation, Remove, Track, Update};
use serde_json::{Value, json};
use writer::Approval;
pub(crate) use writer::write;
pub use writer::{PackageOutcome, ProjectReceipt, WriteConsent};

fn inactive() -> Error {
    Error::validation("Unknown, duplicate or inactive conflict answer.")
}

enum Evaluation {
    Preview(ProjectPlan),
    Written(ProjectReceipt),
    Stale,
}

fn installation<'a>(args: &'a Invocation, op: &Operation) -> Result<Request<'a>> {
    let mut request = Request::parse(args)?;
    if let Some(save) = op.save_base() {
        request.save_base = save;
    }
    Ok(request)
}

pub(crate) fn conflicts(project: &Project, op: Operation) -> Result<Value> {
    if matches!(op, Operation::Track(_) | Operation::Remove(_)) {
        return Err(Error::validation("Expected add or update."));
    }
    let args = op.arguments(project, &Default::default())?;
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
            plan.documents.questions
        } else {
            vec![]
        };
        if !remaining.is_empty() || !members.is_empty() {
            report["draft"] = json!(draft.response(op, plan.session.decisions, remaining, members));
        }
    }
    Ok(report)
}

fn metadata_plan(
    args: &Invocation,
    op: Operation,
    writer: Option<&Approval<'_>>,
) -> Result<Evaluation> {
    let (id, view) = if matches!(op, Operation::Track(_)) {
        let request = Request::parse(args)?;
        let mut evidence = approval::Tracking::default();
        let (inspection, outcome) = track::prepare(&request, |session| {
            evidence.capture(session, args.from.is_some())
        })?;
        let track::Outcome::Ready(verified) = &outcome else {
            if writer.is_some() {
                return Ok(Evaluation::Stale);
            }
            let report = inspection.report(&outcome);
            return Ok(Evaluation::Preview(
                if matches!(outcome, track::Outcome::Unverified) {
                    ProjectPlan::Blocked { view: report }
                } else {
                    ProjectPlan::Unchanged { view: report }
                },
            ));
        };
        let id = evidence.id(&args.root, &op, &inspection, verified);
        if let Some(writer) = writer {
            return writer.commit(Some(id), &crate::packages::Execution::None, |lock, _| {
                verified.commit(lock)
            });
        }
        (id, inspection.report(&outcome))
    } else {
        let plan = RemovalPlan::prepare(args, &super::remove::selection(args)?)?;
        let inspection = plan.inspection();
        let id = approval::removal(&args.root, &op, &plan, &inspection);
        if let Some(writer) = writer {
            return writer.commit(Some(id), &crate::packages::Execution::None, |lock, _| {
                plan.commit(lock)
            });
        }
        (id, inspection.report())
    };
    Ok(Evaluation::Preview(ProjectPlan::Ready {
        reference: ProjectReference {
            version: 1,
            request: op,
            answers: vec![],
            plan_id: hex::encode(id),
        },
        execution: Execution::None,
        view,
    }))
}

pub(crate) fn read(project: &Project, plan: Plan) -> Result<ProjectPlan> {
    // A reader may restore earlier decisions only when resuming their
    // draft. Writers bind the complete answer list to a reviewed plan ID.
    if !plan.answers.is_empty() && plan.resume.is_none() {
        return Err(Error::validation("Previous answers require a draft."));
    }
    let args = plan.arguments(project)?;
    match evaluate(args, plan, None)? {
        Evaluation::Preview(plan) => Ok(plan),
        Evaluation::Stale => Ok(ProjectPlan::Stale),
        Evaluation::Written(_) => unreachable!("a reader cannot supply a writer capability"),
    }
}

fn evaluate(args: Invocation, input: Plan, writer: Option<&Approval<'_>>) -> Result<Evaluation> {
    let op = &input.request;
    if matches!(op, Operation::Track(_) | Operation::Remove(_)) {
        if !input.answers.is_empty() || input.resume.is_some() {
            return Err(Error::validation(
                "Tracking and removal cannot accept file answers.",
            ));
        }
        return metadata_plan(&args, input.request, writer);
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
            return Ok(Evaluation::Stale);
        }
        if let Some(input) = resume.take() {
            if draft
                .as_mut()
                .expect("file draft")
                .id(&session.decisions, [])
                != input.draft_id
            {
                return Ok(Evaluation::Stale);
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
        return Ok(Evaluation::Preview(draft.expect("file draft").response(
            input.request,
            session.decisions,
            remaining,
            vec![],
        )));
    }
    let mut members = Members::default();
    if documents {
        if !members.restore(&args.root, &mut session, prior)? {
            return Ok(Evaluation::Stale);
        }
        if let Some(input) = resume {
            let Some(draft) = draft.as_mut() else {
                return Ok(Evaluation::Stale);
            };
            if draft.id(&session.decisions, members.remaining()) != input.draft_id {
                return Ok(Evaluation::Stale);
            }
            for selection in &input.answers {
                members.answer(&mut session, selection)?;
            }
            members.load(&args.root, &session)?;
        }
        let pending = members.take_remaining();
        if !pending.is_empty() {
            if writer.is_some() {
                return Ok(Evaluation::Stale);
            }
            return Ok(Evaluation::Preview(
                draft.expect("document draft").response(
                    input.request,
                    session.decisions,
                    vec![],
                    pending,
                ),
            ));
        }
    } else if !prior.is_empty() || resume.is_some() {
        return Ok(Evaluation::Stale);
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
        return Ok(Evaluation::Preview(ProjectPlan::Unchanged { view }));
    };
    Ok(Evaluation::Preview(ProjectPlan::Ready {
        reference: ProjectReference {
            version: 1,
            request: input.request,
            answers: plan.session.decisions,
            plan_id: hex::encode(id),
        },
        execution: plan.execution,
        view,
    }))
}
