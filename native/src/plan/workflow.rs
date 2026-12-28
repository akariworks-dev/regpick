//! Terminal choices adapt a session before it is turned into a reviewed
//! proposal. A JSON command never asks questions or enters the writer.
use super::conflicts::{answers, show_diff};
use super::installation::Prepared;
use super::preview;
use super::request::{Kind, Mode, Request};
use super::session::Session;
use crate::cli::{Args, field};
use crate::error::{Error, Result};
use crate::output;
use crate::prompt;
use crate::transaction::{self, Mutation};
use serde_json::{Value, json};

pub fn run(args: &Args) -> Result<Value> {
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
        && !args.has("yes")
        && request.expected.is_none()
        && (request.kind == Kind::Add || !args.has("all"))
    {
        answers(&request, &mut session)?;
    }
    let plan = Prepared::build(session, &request)?;
    match request.mode {
        Mode::Preview => {
            let report = preview::preview(&request, &plan)?;
            // Locations belong to this checked plan only. Present them
            // before dropping it, without extending the JSON contract.
            if !args.has("json") {
                super::render::preview(&request, &plan, &report);
            }
            Ok(report)
        }
        Mode::Conflicts => Ok(preview::conflicts(&request, &plan)),
        Mode::Apply => {
            plan.check(&request)?;
            approve_documents(&request, &plan)?;
            let auto_base = if request.guided_update() && plan.session.reason(&request).is_none() {
                review(&request, &plan)?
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
            if args.has("save-base")
                && plan.session.reason(&request).is_some()
                && !plan.session.changes.is_empty()
            {
                output::line!("Saved merge bases: {}", plan.originals.private_count());
            }
            for file in plan
                .session
                .changes
                .iter()
                .filter(|c| c.changed)
                .flat_map(|c| &c.files)
                .filter(|f| f.merged.is_some())
            {
                output::line!("Merged {}", field(&file.path));
            }
            if auto_base && plan.session.reason(&request).is_none() {
                match plan.cache_writes(lock) {
                    Ok(0) => {}
                    Ok(count) => output::line!("Saved private originals for {count} file(s)."),
                    Err(e) => output::error!(
                        "Could not cache private originals. {}",
                        prompt::text(&e.message)
                    ),
                }
            }
            Ok(json!({"message":message}))
        }
    }
}

fn approve_documents(request: &Request<'_>, plan: &Prepared) -> Result<()> {
    let confirmed = request.args.has("yes") || request.expected.is_some();
    plan.documents.show(request.interactive && !confirmed);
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
        prompt::approve(
            "Apply these changes to shared CSS or JSON?",
            false,
            "Shared document changes cancelled.",
        )?;
    }
    Ok(())
}

fn review(request: &Request<'_>, plan: &Prepared) -> Result<bool> {
    let mut changes = 0;
    let mut private = false;
    let mut writes = vec![];
    for change in plan.session.changes.iter().filter(|c| c.changed) {
        changes += 1;
        output::line!("{} ({})", field(&change.item.name), field(&change.source));
        for file in change.files.iter().filter(|f| f.writes()) {
            output::line!("  {} {}", file.action(), field(&file.path));
            private |= change.record.portable_bases != Some(true);
            writes.push(file);
        }
    }
    let mut options = vec![];
    if !writes.is_empty() {
        options.push(("diff", "Show planned file diffs", ""));
    }
    options.push(("cancel", "Cancel update", ""));
    if private {
        options.push((
            "save",
            "Apply and save private originals for future merges",
            "",
        ));
    }
    options.push((
        "apply",
        if private {
            "Apply without saving private originals"
        } else {
            "Apply update"
        },
        "",
    ));
    let question = format!(
        "Update {changes} component(s), write {} source file(s) and update the lockfile?",
        writes.len()
    );
    loop {
        match prompt::select(&question, &options)? {
            "diff" => {
                for f in &writes {
                    show_diff(request, f)?;
                }
            }
            "save" => return Ok(true),
            "apply" => return Ok(false),
            _ => return Err(prompt::cancelled("Update cancelled.")),
        }
    }
}

fn approve(request: &Request<'_>, plan: &Prepared) -> Result<bool> {
    let args = request.args;
    let yes = args.has("yes");
    if let Some(id) = request.expected
        && !yes
    {
        prompt::approve(
            &format!("Apply reviewed plan {}?", hex::encode(id)),
            false,
            "Update cancelled.",
        )?;
    }
    for warning in &plan.resolution.warnings {
        output::line!("{}", prompt::text(&warning.describe()));
    }
    for change in plan.session.changes.iter().filter(|c| c.changed) {
        for path in &change.detached {
            output::line!("No longer tracked, left on disk: {}", field(path));
        }
    }
    if request.interactive && !yes && request.expected.is_none() && !request.guided_update() {
        let mut count = 0;
        for t in &plan.targets {
            if t.resource == "file" && matches!(t.mutation, Mutation::Write(_)) {
                output::line!("{}", field(&t.path));
                count += 1;
            }
        }
        if request.kind == Kind::Add && count > 0 {
            prompt::approve(
                &format!(
                    "Write {count} file{} as listed?",
                    if count == 1 { "" } else { "s" }
                ),
                true,
                "User cancelled",
            )?;
        } else if request.kind == Kind::Update
            && !request.filtered()
            && !args.has("all")
            && plan.session.reason(request).is_none()
        {
            prompt::approve(
                "Apply the selected updates and update the lockfile?",
                false,
                "Update cancelled.",
            )?;
        }
    }
    let packages = plan
        .resolution
        .packages
        .all()
        .map(field)
        .collect::<Vec<_>>()
        .join(", ");
    if args.has("no-install") && !packages.is_empty() {
        output::line!(
            "Skipped package installation (--no-install). Required packages: {packages}. Run regpick doctor to review undeclared dependencies."
        );
    }
    if matches!(plan.execution, crate::packages::Execution::Offline) {
        output::line!(
            "Offline mode skipped package installation. Run regpick doctor to review undeclared dependencies."
        );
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
    output::line!("Required packages: {packages}");
    prompt::confirm(&format!("Install dependencies using {manager}?"), true)
}
