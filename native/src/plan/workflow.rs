//! Terminal choices adapt a session before it is turned into a reviewed
//! proposal. A JSON command never asks questions or enters the writer.
use super::conflicts::answers;
use super::installation::Prepared;
use super::preview;
use super::request::{Kind, Mode, Request};
use super::session::Session;
use crate::error::{Error, ErrorCode, Result};
use crate::interaction::{Confirm, Notice, PackageChoice, ReviewDecision};
use crate::invocation::Invocation;
use crate::transaction::{self, Mutation};
use serde_json::{Value, json};

pub fn run(args: &Invocation) -> Result<Value> {
    let request = Request::parse(args)?;
    let pending = if request.expected.is_some() || request.guided_update() {
        transaction::Pending::Reject
    } else {
        transaction::Pending::Recover
    };
    pending.preview_or_write(args, request.mode != Mode::Apply, |lock| {
        execute(request, lock)
    })
}

fn execute(request: Request<'_>, lock: Option<&crate::lock::ProjectLock>) -> Result<Value> {
    let args = request.args;
    let mut session = Session::load(&request)?;
    session.select_updates(&request)?;
    if request.mode == Mode::Apply
        && request.interactive
        && !args.approved
        && request.expected.is_none()
        && (request.kind == Kind::Add || !args.all)
    {
        answers(&request, &mut session)?;
    }
    let plan = Prepared::build(session, &request)?;
    match request.mode {
        Mode::Preview => {
            let report = preview::preview(&request, &plan)?;
            // Locations belong to this checked plan only. Present them
            // before dropping it, without extending the JSON contract.
            if !args.machine {
                args.ui().notify(Notice::Preview(
                    &request.review_context(),
                    &plan.proposal(),
                    &report,
                ));
            }
            Ok(report)
        }
        Mode::Conflicts => {
            Ok(super::report::Report::build(request.kind, &plan).command(request.kind))
        }
        Mode::Apply => {
            plan.check(&request)?;
            approve_documents(&request, &plan)?;
            let auto_base = if request.guided_update() && plan.session.reason(&request).is_none() {
                match args
                    .ui()
                    .review(&request.review_context(), &plan.proposal())?
                {
                    ReviewDecision::Cancel => {
                        return Err(Error::new(ErrorCode::UserCancelled, "Update cancelled."));
                    }
                    ReviewDecision::Apply => false,
                    ReviewDecision::ApplyAndCacheOriginals => true,
                }
            } else {
                request.auto_base()
            };
            let commands = approve(&request, &plan)?;
            let message = match plan.session.reason(&request) {
                Some("no_components") => "No components tracked.",
                Some("no_selection") => "No components selected.",
                Some(_) => "Everything is up to date.",
                None => "Done.",
            };
            let lock = lock.expect("apply lock");
            plan.apply(
                &request,
                lock,
                commands.then_some(transaction::PackageIo::Terminal),
            )?;
            if args.save_base
                && plan.session.reason(&request).is_some()
                && !plan.session.changes.is_empty()
            {
                args.ui()
                    .notify(Notice::SavedBases(plan.originals.private_count()));
            }
            for file in plan
                .session
                .changes
                .iter()
                .filter(|c| c.changed)
                .flat_map(|c| &c.files)
                .filter(|f| f.merged.is_some())
            {
                args.ui().notify(Notice::Merged(&file.path));
            }
            if auto_base && plan.session.reason(&request).is_none() {
                match plan.cache_writes(lock) {
                    Ok(0) => {}
                    Ok(count) => args.ui().notify(Notice::Cached(count)),
                    Err(e) => args.ui().notify(Notice::CacheFailure(&e.message)),
                }
            }
            Ok(json!({"message":message}))
        }
    }
}

fn approve_documents(request: &Request<'_>, plan: &Prepared) -> Result<()> {
    let confirmed = request.args.approved || request.expected.is_some();
    request.args.ui().notify(Notice::Documents(
        &plan.documents.changes,
        request.interactive && !confirmed,
    ));
    if !confirmed
        && plan
            .targets
            .iter()
            .any(|t| t.resource != "file" && matches!(t.mutation, Mutation::Write(_)))
    {
        if !request.interactive {
            return Err(Error::validation(
                "Review changes to shared CSS or JSON with --diff and use --yes to approve them.",
            ));
        }
        request.args.ui().confirm(Confirm::Documents)?;
    }
    Ok(())
}

fn approve(request: &Request<'_>, plan: &Prepared) -> Result<bool> {
    let args = request.args;
    let yes = args.approved;
    if let Some(id) = request.expected
        && !yes
    {
        args.ui().confirm(Confirm::Reviewed(id))?;
    }
    for warning in &plan.resolution.warnings {
        args.ui().notify(Notice::Warning(&warning.describe()));
    }
    for change in plan.session.changes.iter().filter(|c| c.changed) {
        for path in &change.detached {
            args.ui().notify(Notice::Detached(path));
        }
    }
    if request.interactive && !yes && request.expected.is_none() && !request.guided_update() {
        let mut count = 0;
        for t in &plan.targets {
            if t.resource == "file" && matches!(t.mutation, Mutation::Write(_)) {
                args.ui().notify(Notice::Writing(&t.path));
                count += 1;
            }
        }
        if request.kind == Kind::Add && count > 0 {
            args.ui().confirm(Confirm::Add(count))?;
        } else if request.kind == Kind::Update
            && !request.filtered()
            && !args.all
            && plan.session.reason(request).is_none()
        {
            args.ui().confirm(Confirm::Update)?;
        }
    }
    let packages = &plan.resolution.packages;
    if args.no_install && packages.all().next().is_some() {
        args.ui().notify(Notice::NoInstall(packages));
    }
    if matches!(plan.execution, crate::packages::Execution::Offline) {
        args.ui().notify(Notice::Offline);
    }
    let crate::packages::Execution::Install { manager, .. } = &plan.execution else {
        return Ok(false);
    };
    if yes {
        return Ok(true);
    }
    if !request.interactive {
        return Err(Error::validation(
            "New packages require approval. Review the plan with --dry-run, then pass --yes to install them or --yes --no-install to skip package installation.",
        ));
    }
    Ok(args.ui().packages(manager, packages)? == PackageChoice::Install)
}
