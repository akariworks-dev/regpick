//! Metadata-only adoption. Classification must finish for every component
//! before constructing any write, even when some files already match.
use super::installation::Prepared;
use super::preview::file_diff;
use super::request::{Mode, Request};
use super::session::Session;
use crate::bases::Audit;
use crate::cli::{Args, field};
use crate::error::{Error, Result};
use crate::history::Tree;
use crate::prompt;
use crate::transaction::{self, Mutation};
use path_clean::PathClean;
use regpick_policy::{Action, Base, Evidence, Tracking, evidence, track_record};
use serde_json::{Value, json};

pub fn run(args: &Args) -> Result<Value> {
    let request = Request::parse(args)?;
    let root = &args.root;
    let lock = (request.mode == Mode::Apply)
        .then(|| transaction::begin_command(args, true))
        .transpose()?;
    let history = args
        .value("from")
        .map(|revision| Tree::installation(root, revision))
        .transpose()?;
    let mut session = Session::with_history(&request, history.as_ref())?;
    let mut components = vec![];
    let mut checks = vec![];
    let mut blocked = false;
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
            if args.has("diff") && local != "unchanged" {
                row["diff"] = json!(file_diff(root, f)?);
            }
            files.push(row);
            f.action = Action::Preserve;
            checks.push(f.target(false));
        }
        let paths_changed =
            !change.detached.is_empty() || existing.is_some_and(|r| !r.skipped().is_empty());
        let result = track_record(change.previous, files.len(), paths_changed, verified);
        let reason = match result {
            Tracking::NoFiles => Some("no_files"),
            Tracking::PathsChanged => Some("paths_changed"),
            Tracking::Unverified => Some("unverified_files"),
            _ => None,
        };
        let action = match result {
            Tracking::Record => {
                change.changed = true;
                if let Some(tree) = &history {
                    change
                        .record
                        .extra
                        .insert("trackedFrom".into(), json!(tree.commit));
                }
                "track"
            }
            Tracking::AlreadyTracked => "already_tracked",
            _ => {
                blocked = true;
                "blocked"
            }
        };
        let item = &change.item;
        let mut component = json!({"source":change.source,"name":item.name,"files":files,"action":action,
            "dependencies":item.dependencies,"devDependencies":item.dev_dependencies,"registryDependencies":item.registry_dependencies});
        if let Some(reason) = reason {
            component["blockReason"] = reason.into();
        }
        if let Some(previous) = existing {
            let mut report = json!(audit.inspect(root, previous));
            if !args.has("bases") {
                report.as_object_mut().unwrap().swap_remove("files");
            }
            component["existingBases"] = report;
        }
        components.push(component);
    }
    session.changes.retain(|c| !c.previous);
    let count = session.changes.len();
    let status = if blocked {
        "unverified"
    } else if count == 0 {
        "already_tracked"
    } else {
        "ready"
    };
    let mut report = json!({"schemaVersion":1,"command":"track","commit":history.as_ref().map(|t|&t.commit),
        "status":status,"components":components,"bases":if args.has("portable"){"portable"}else{"private"}});
    if blocked || count == 0 {
        if lock.is_none() {
            return Ok(report);
        }
        if blocked {
            return Err(Error::validation(
                "Could not verify every original. Supply the installation commit and matching registry files. Nothing was tracked.",
            ));
        }
        return Ok(json!({"message":"The selected files are already tracked."}));
    }
    let plan = Prepared::build(session, &request)?;
    plan.documents.attach(&mut report, false);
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
    let Some(lock) = lock else {
        return Ok(report);
    };
    render(&report);
    if !args.has("yes") {
        prompt::approve(
            "Save the verified registry originals and lock records?",
            false,
            "Tracking cancelled.",
        )?;
    }
    plan.session.inputs.verify(root)?;
    for file in &checks {
        file.verify(root, false)?;
    }
    plan.originals.save(root, true)?;
    plan.session.inputs.verify(root)?;
    transaction::track(&lock, plan.session.previous.hash, &plan.next, &checks)?;
    Ok(json!({"message":format!("Tracking {count} component{}.",if count==1{""}else{"s"})}))
}

pub fn render(result: &Value) {
    println!(
        "Comparing against {}.",
        result["commit"].as_str().unwrap_or("working files")
    );
    for c in result["components"].as_array().expect("tracking result") {
        println!(
            "{} {} ({})",
            c["action"].as_str().unwrap_or_default(),
            field(c["name"].as_str().unwrap_or_default()),
            field(c["source"].as_str().unwrap_or_default())
        );
        for file in c["files"].as_array().expect("files") {
            println!(
                "  {:16} {} ({} locally)",
                file["evidence"].as_str().unwrap_or_default(),
                field(file["path"].as_str().unwrap_or_default()),
                file["local"].as_str().unwrap_or_default()
            );
            if let Some(diff) = file["diff"].as_str() {
                print!("{}", prompt::text(diff));
            }
        }
        if let Some(bases) = c.get("existingBases") {
            println!(
                "  Verified originals: {}/{}.",
                bases["verified"], bases["total"]
            );
        }
    }
    if result["status"] == "unverified" {
        println!(
            "No files will be tracked. Check the installation commit and matching registry version."
        );
    }
}
