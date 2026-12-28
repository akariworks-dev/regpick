//! Terminal choices adapt a session before it is turned into a reviewed
//! proposal. A JSON command never asks questions or enters the writer.
use super::installation::Prepared;
use super::preview;
use super::request::{Kind, Mode, Request};
use super::session::Session;
use crate::cli::{Args, field};
use crate::error::{Error, Result};
use crate::output;
use crate::prompt;
use crate::transaction::{self, Mutation};
use regpick_policy::{Action, Base};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};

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
            plan.apply(&request, lock, commands)?;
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

fn questions(session: &Session) -> VecDeque<(usize, usize)> {
    session
        .changes
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, c)| c.changed)
        .flat_map(|(i, c)| {
            c.files
                .iter()
                .enumerate()
                .filter(|(_, f)| f.conflict())
                .map(move |(j, _)| (i, j))
        })
        .collect()
}

fn answers(request: &Request<'_>, session: &mut Session) -> Result<()> {
    let mut pending = questions(session);
    let mut all = None;
    let mut untracked = HashSet::new();
    let mut declined = vec![0usize; session.changes.len()];
    while let Some(&(i, j)) = pending.front() {
        let change = &session.changes[i];
        let f = &change.files[j];
        let choice = if let Some(action) = all {
            action
        } else {
            let (keep, replace) = if f.has_overlap() {
                (
                    "Leave this path untouched and mark the update as handled",
                    "Replace the entire file, including local edits",
                )
            } else {
                ("Leave this path untouched", "Write this file")
            };
            let mut options = vec![
                ("diff", "Show diff", ""),
                ("local", "Keep local changes", keep),
                ("registry", "Accept registry version", replace),
            ];
            let remaining;
            if pending.len() > 1 {
                if request.kind == Kind::Add {
                    options.extend([
                        ("none", "Keep all remaining local files", ""),
                        ("all", "Accept all remaining registry files", ""),
                    ]);
                } else {
                    remaining = format!("Choose from {} unresolved files", pending.len());
                    options.push(("group", "Review several files", &remaining));
                }
            }
            options.extend([
                (
                    "skip-component",
                    "Skip component",
                    "Also skip components that require it",
                ),
                (
                    "abort",
                    "Abort",
                    if request.kind == Kind::Add {
                        "Cancel installation"
                    } else {
                        "Cancel the entire update"
                    },
                ),
            ]);
            let title = format!(
                "Conflict in {} ({} from {})",
                f.description(),
                change.item.name,
                change.source
            );
            prompt::select(&title, &options)?
        };
        let mut selected = vec![(i, j)];
        let choice = match choice {
            "diff" => {
                show_diff(request, f)?;
                continue;
            }
            "none" => {
                all = Some("local");
                "local"
            }
            "all" => {
                all = Some("registry");
                "registry"
            }
            "abort" => {
                return Err(prompt::cancelled(if request.kind == Kind::Add {
                    "Installation cancelled."
                } else {
                    "Update cancelled."
                }));
            }
            "group" => {
                let choices: Vec<_> = pending
                    .iter()
                    .map(|&(i, j)| {
                        let c = &session.changes[i];
                        (
                            c.files[j].description(),
                            format!("{} from {}", c.item.name, c.source),
                        )
                    })
                    .collect();
                let picks = prompt::multiselect(
                    "Select conflicts to review together (empty selection goes back)",
                    false,
                    choices
                        .iter()
                        .map(|(name, hint)| (name.as_str(), hint.as_str())),
                )?;
                if picks.is_empty() {
                    continue;
                }
                for &k in &picks {
                    let (name, owner) = &choices[k];
                    output::line!("{} ({})", field(name), field(owner));
                }
                selected = picks.into_iter().map(|k| pending[k]).collect();
                let Some(action) = review_group(request, session, &selected)? else {
                    continue;
                };
                action
            }
            value => value,
        };
        let mut skipped = HashSet::new();
        let rebuild = selected.len() != 1 || selected[0] != (i, j);
        for (i, j) in selected {
            let change = &mut session.changes[i];
            let f = &mut change.files[j];
            let id = f.conflict_id(request.kind, &change.source, &change.item.name);
            session.decisions.push(json!({"id":id,"choice":choice}));
            match choice {
                "skip-component" => {
                    skipped.insert(change.key.clone());
                }
                "local" => {
                    f.action = Action::Preserve;
                    if f.base == Base::Untracked {
                        untracked.insert((change.key.clone(), f.path.clone()));
                        change
                            .record
                            .skipped_paths
                            .get_or_insert_default()
                            .push(f.path.clone());
                    }
                    declined[i] += 1;
                    if !change.previous && declined[i] == change.files.len() {
                        skipped.insert(change.key.clone());
                    }
                }
                "registry" => {
                    f.action = if f.before.is_some() {
                        Action::Replace
                    } else {
                        Action::Create
                    }
                }
                _ => return Err(Error::validation("Invalid conflict selection.")),
            }
        }
        if skipped.is_empty() {
            if rebuild {
                pending = questions(session);
            } else {
                pending.pop_front();
            }
        } else {
            let prior: Vec<_> = session
                .changes
                .iter()
                .zip(declined)
                .map(|(c, count)| (c.key.clone(), count))
                .collect();
            session.prune(&skipped);
            let mut indices = prior
                .into_iter()
                .collect::<std::collections::HashMap<_, _>>();
            declined = session
                .changes
                .iter()
                .map(|c| indices.remove(&c.key).unwrap_or_default())
                .collect();
            for key in indices.keys() {
                output::line!("Skipped component: {}", field(key));
            }
            pending = questions(session);
        }
    }
    if !untracked.is_empty() {
        for c in &mut session.changes {
            c.record
                .files
                .retain(|f| !untracked.contains(&(c.key.clone(), f.path.clone())));
        }
    }
    Ok(())
}

fn review_group(
    request: &Request<'_>,
    session: &Session,
    selected: &[(usize, usize)],
) -> Result<Option<&'static str>> {
    let count = selected.len();
    loop {
        match prompt::select(
            &format!("Review selected conflicts ({count})"),
            &[
                ("diff", "Show selected diffs", ""),
                (
                    "local",
                    "Keep local changes for selected files",
                    "Keep each whole file",
                ),
                (
                    "registry",
                    "Accept registry versions for selected files",
                    "Replace each whole file",
                ),
                ("back", "Back to individual review", ""),
                ("abort", "Abort update", ""),
            ],
        )? {
            "diff" => {
                for &(i, j) in selected {
                    let file = &session.changes[i].files[j];
                    output::line!("{}", field(&file.description()));
                    show_diff(request, file)?;
                }
            }
            "back" => return Ok(None),
            "registry" => {
                let yes = prompt::confirm(
                    &format!(
                        "Replace local changes in the selected files ({count}) with registry versions?"
                    ),
                    false,
                )?;
                return Ok(yes.then_some("registry"));
            }
            "local" => return Ok(Some("local")),
            _ => return Err(prompt::cancelled("Update cancelled.")),
        }
    }
}

fn show_diff(request: &Request<'_>, file: &super::change::File) -> Result<()> {
    let patch = preview::file_diff(&request.args.root, file)?;
    super::render::diff(file, patch.as_deref());
    Ok(())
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
    if plan.execution.kind == "offline" {
        output::line!(
            "Offline mode skipped package installation. Run regpick doctor to review undeclared dependencies."
        );
    }
    if plan.execution.commands.is_empty() {
        return Ok(false);
    }
    if yes {
        return Ok(true);
    }
    if !request.interactive {
        return Err(Error::validation(
            "New packages require approval. Review the plan with --dry-run, then pass --yes to install them or --yes --no-install to skip package installation.",
        ));
    }
    output::line!("Required packages: {packages}");
    let manager = plan.execution.manager.as_deref().unwrap_or_default();
    prompt::confirm(&format!("Install dependencies using {manager}?"), true)
}
