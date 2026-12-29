//! Metadata-only adoption. Classification must finish for every component
//! before constructing any write, even when some files already match.
use super::installation::Prepared;
use super::preview::file_diff;
use super::request::{Mode, Request};
use super::session::Session;
use crate::bases::Audit;
use crate::error::{Error, Result};
use crate::history::Tree;
use crate::invocation::Invocation;
use crate::transaction::{self, Mutation};
use path_clean::PathClean;
use regpick_policy::{Action, Base, Evidence, Tracking, evidence, track_batch, track_record};
use serde_json::{Value, json};

pub fn run(args: &Invocation) -> Result<Value> {
    let request = Request::parse(args)?;
    transaction::Pending::Reject.preview_or_write(args, request.mode != Mode::Apply, |lock| {
        execute(request, lock)
    })
}

pub(super) enum Outcome {
    Unverified,
    AlreadyTracked,
    Ready(Box<Verified>),
}

/// The first two fields are v1 approval evidence. Keep display diffs
/// separate until rendering so approval never copies or hashes their bytes.
pub(super) struct Inspection {
    pub commit: Option<String>,
    pub components: Value,
    portable: bool,
    diffs: Vec<(usize, usize, Option<String>)>,
}

impl Inspection {
    pub fn report(mut self, outcome: &Outcome) -> Value {
        let status = match outcome {
            Outcome::Unverified => "unverified",
            Outcome::AlreadyTracked => "already_tracked",
            Outcome::Ready(_) => "ready",
        };
        for (i, j, diff) in self.diffs {
            self.components[i]["files"][j]["diff"] = diff.into();
        }
        let mut report = json!({
            "schemaVersion": 1, "command": "track", "commit": self.commit,
            "status": status, "components": [], "bases": if self.portable { "portable" } else { "private" }
        });
        report["components"] = self.components;
        if let Outcome::Ready(verified) = outcome {
            verified.plan.documents.attach(&mut report, false);
        }
        report
    }
}

pub(super) struct Verified {
    pub plan: Prepared,
    pub checks: Vec<crate::transaction::Target>,
}

fn execute(request: Request<'_>, lock: Option<&crate::lock::ProjectLock>) -> Result<Value> {
    let (inspection, outcome) = prepare(&request, |_| {})?;
    let report = inspection.report(&outcome);
    let Some(lock) = lock else { return Ok(report) };
    request
        .args
        .ui()
        .notify(crate::interaction::Notice::Tracking(&report));
    let verified = match outcome {
        Outcome::Ready(verified) => verified,
        Outcome::Unverified => {
            return Err(Error::validation(
                "Could not verify every original. Supply the installation commit and matching registry files. Nothing was tracked.",
            ));
        }
        Outcome::AlreadyTracked => {
            return Ok(json!({"message":"The selected files are already tracked."}));
        }
    };
    if !request.args.approved {
        request
            .args
            .ui()
            .confirm(crate::interaction::Confirm::Tracking)?;
    }
    let count = verified.plan.session.changes.len();
    verified.commit(lock)?;
    Ok(json!({"message":format!("Tracking {count} component{}.",if count==1{""}else{"s"})}))
}

/// A reviewed plan also binds candidates that are already tracked. Give the
/// SDK their original evidence before retaining only newly verified owners.
pub(super) fn prepare(
    request: &Request<'_>,
    capture: impl FnOnce(&Session),
) -> Result<(Inspection, Outcome)> {
    let args = request.args;
    let root = &args.root;
    let history = args
        .from
        .as_deref()
        .map(|revision| Tree::installation(root, revision))
        .transpose()?;
    let mut session = Session::with_history(request, history.as_ref())?;
    let mut components = vec![];
    let mut checks = vec![];
    let mut batch = Tracking::AlreadyTracked;
    let mut diffs = Vec::new();
    let mut audit = Audit::new(root, false);
    for change in &mut session.changes {
        let existing = session.previous.state.components.get(&change.key);
        let mut files = vec![];
        let mut verified = 0;
        for (index, f) in change.files.iter_mut().enumerate() {
            if f.resolved != root.join(&f.path).clean() {
                return Err(Error::validation(format!(
                    "Cannot track a symlinked target at {}.",
                    f.path
                )));
            }
            let local = match f.before {
                None => "missing",
                Some(hash) if hash == f.incoming => "unchanged",
                Some(_) => "modified",
            };
            let stored = match f.base {
                Base::Untracked => None,
                Base::Tracked(hash) => hash,
            };
            let proof = evidence(
                change.previous,
                stored,
                f.before,
                history.is_some(),
                f.original,
                f.incoming,
            );
            let name = match proof {
                Evidence::AlreadyTracked => "already_tracked",
                Evidence::WorkingTree => "working_tree",
                Evidence::Git => "git",
                Evidence::Missing => "missing",
                Evidence::NotInCommit => "not_in_commit",
                Evidence::Mismatch => "mismatch",
            };
            if matches!(
                proof,
                Evidence::AlreadyTracked | Evidence::WorkingTree | Evidence::Git
            ) {
                verified += 1;
            }
            let mut row = json!({"path":f.path,"local":local,"evidence":name});
            if let Some(data) = change.record.files[index].extra.get("shadcnTransform") {
                row["shadcnTransform"] = data.clone();
            }
            if f.needs_installation_commit && !change.previous {
                row["needsInstallationCommit"] = true.into();
            }
            if args.diff && local != "unchanged" {
                diffs.push((components.len(), index, file_diff(root, f)?));
            }
            files.push(row);
            f.action = Action::Preserve;
            checks.push(f.target(false));
        }
        let paths_changed =
            !change.detached.is_empty() || existing.is_some_and(|r| !r.skipped().is_empty());
        let result = track_record(change.previous, files.len(), paths_changed, verified);
        batch = track_batch(batch, result);
        let reason = match result {
            Tracking::NoFiles => Some("no_files"),
            Tracking::PathsChanged => Some("paths_changed"),
            Tracking::Unverified => Some("unverified_files"),
            _ => None,
        };
        let action = match result {
            Tracking::Record => {
                change.changed = true;
                "track"
            }
            Tracking::AlreadyTracked => "already_tracked",
            _ => "blocked",
        };
        let item = &change.item;
        let mut component = json!({"source":change.source,"name":item.name,"files":[],"action":action,
            "dependencies":item.dependencies,"devDependencies":item.dev_dependencies,"registryDependencies":item.registry_dependencies});
        component["files"] = Value::Array(files);
        if let Some(reason) = reason {
            component["blockReason"] = reason.into();
        }
        if let Some(previous) = existing {
            let mut report = json!(audit.inspect(root, previous));
            if !args.bases {
                report.as_object_mut().unwrap().swap_remove("files");
            }
            component["existingBases"] = report;
        }
        components.push(component);
    }
    let inspection = Inspection {
        commit: history.map(|tree| tree.commit),
        components: Value::Array(components),
        portable: args.portable,
        diffs,
    };
    match batch {
        Tracking::Record => (),
        Tracking::AlreadyTracked => return Ok((inspection, Outcome::AlreadyTracked)),
        _ => return Ok((inspection, Outcome::Unverified)),
    }
    capture(&session);
    session.changes.retain(|c| !c.previous);
    if let Some(commit) = &inspection.commit {
        for change in &mut session.changes {
            change
                .record
                .extra
                .insert("trackedFrom".into(), json!(commit));
        }
    }
    let plan = Prepared::build(session, request)?;
    for target in &plan.targets {
        if !matches!(target.mutation, Mutation::Check) {
            let label = if target.resource == "json" {
                "jsonProperties"
            } else {
                "cssVars"
            };
            return Err(Error::validation(format!(
                "Tracking requires matching {label} in the working tree. Review add --diff first."
            )));
        }
        if target.resource != "file" {
            checks.push(target.clone());
        }
    }
    Ok((
        inspection,
        Outcome::Ready(Box::new(Verified { plan, checks })),
    ))
}

impl Verified {
    pub fn commit(&self, lock: &crate::lock::ProjectLock) -> Result<()> {
        let Self { plan, checks } = self;
        let root = &lock.root;
        lock.idle()?;
        if crate::paths::file_hash(&root.join(crate::paths::LOCKFILE))?
            != plan.session.previous.hash
        {
            return Err(Error::validation(
                "Project lockfile changed while planning. Retry the command.",
            ));
        }
        plan.session.inputs.verify(root)?;
        for file in checks {
            file.verify(root, false)?;
        }
        plan.originals.save(root, true)?;
        plan.session.inputs.verify(root)?;
        transaction::track(
            lock,
            plan.session.previous.hash,
            &plan.next,
            checks,
            plan.required_bases()?,
        )
    }
}
