//! Collect a read-only observation in process. Release all per-project
//! compiler, filesystem and registry data before inspecting the next row.
use super::model::{
    Bases, Candidate, Counts, Doctor, Health, Outcome, Provenance, Revision, Scope, Summary, Types,
};
use crate::error::Result;
use crate::hash;
use crate::inspect;
use crate::interaction::Notice;
use crate::invocation::Invocation;
use crate::merge::Issue;
use crate::plan::{installation::Prepared, request::Request, session::Session, typecheck};
use crate::selection::{SHADCN, qualified};
use crate::transaction::Mutation;
use regpick_policy::Digest;
use std::collections::HashSet;
use std::path::Path;

#[derive(Default)]
struct Observation {
    summary: Summary,
    source: Option<String>,
    lock: Option<Option<Digest>>,
    consistent: bool,
}

fn counts(plan: &Prepared) -> Counts {
    let mut result = Counts {
        writes: plan
            .targets
            .iter()
            .filter(|t| !matches!(t.mutation, Mutation::Check))
            .count() as u64,
        packages: plan.resolution.packages.all().count() as u64,
        warnings: plan.resolution.warnings.len() as u64,
        ..Counts::default()
    };
    for c in plan.session.changes.iter().filter(|c| c.changed) {
        result.components += 1;
        result.detached += c.detached.len() as u64;
        for file in &c.files {
            result.merges += u64::from(file.merged.is_some());
            result.conflicts += u64::from(file.conflict());
            result.missing_bases += u64::from(matches!(file.issue, Some(Issue::MissingBase)));
        }
    }
    result
}

fn comparison(reason: Option<&str>, counts: &Counts, skipped: bool) -> Outcome {
    match reason {
        Some("no_components") => Outcome::Untracked,
        Some("no_updates") if !skipped => Outcome::Current,
        Some(_) => Outcome::NotChecked,
        None if counts.missing_bases > 0 => Outcome::MissingBase,
        None if counts.conflicts > 0 => Outcome::Conflict,
        None if counts.merges > 0 => Outcome::Merge,
        None => Outcome::Ready,
    }
}

fn observe(args: &Invocation) -> Result<Observation> {
    let request = Request::parse(args)?;
    let plan = Prepared::build(Session::load(&request)?, &request)?;
    let session = &plan.session;
    let counts = counts(&plan);
    let outcome = comparison(
        session.reason(&request),
        &counts,
        !session.skipped.is_empty(),
    );
    let mut candidate = Candidate {
        version: 3,
        outcome,
        ..Candidate::default()
    };
    let mut provenance = None;
    if outcome.compared() {
        let mut registries = HashSet::new();
        for change in &session.changes {
            let source = change.source.as_str();
            registries.insert(if source == SHADCN {
                qualified(&change.item.name).map_or(source, |p| p.0)
            } else {
                source
            });
        }
        candidate.scope = Some(Scope {
            components: session.changes.len() as u64,
            registries: registries.len() as u64,
        });
        candidate.counts = counts;
        candidate.candidate_id = session.candidate.clone();
        for entry in &session.external {
            candidate.external_dependencies.push(Revision {
                id: entry["id"].as_str().unwrap_or_default().into(),
                revision: entry["revision"].as_str().map(String::from),
            });
        }
        if !session.changes.is_empty() {
            let plugins = session
                .plugins
                .used(&session.changes)
                .map(|p| {
                    let id = hash::json(&("regpick.plugin.v1", &p.name));
                    let revision = hash::json(&(&id, &p.kind, p.api_version, &p.version));
                    Revision {
                        id,
                        revision: Some(revision),
                    }
                })
                .collect();
            provenance = Some(Provenance {
                version: 1,
                plugins,
            });
        }
    }
    let typecheck = match typecheck::check(&request, &plan)["status"].as_str() {
        Some("passed") => Types::Passed,
        Some("failed") => Types::Failed,
        Some("no_changes") => Types::NoChanges,
        Some("incomplete") => Types::Incomplete,
        _ => Types::NotChecked,
    };
    let consistent = session.changes.iter().filter(|c| !c.changed).all(|c| {
        session
            .previous
            .state
            .components
            .get(&c.key)
            .is_some_and(|r| {
                c.item
                    .version
                    .as_deref()
                    .is_none_or(|v| v == r.version.as_deref().unwrap_or("0.0.0"))
            })
    });
    Ok(Observation {
        summary: Summary {
            version: 4,
            candidate,
            bases: Bases::NotChecked,
            typecheck,
            provenance,
        },
        source: session.changes.first().map(|c| c.source.clone()),
        lock: Some(session.previous.hash),
        consistent,
    })
}

fn inspect_project(args: &Invocation, observed: &Observation) -> Result<(Health, Bases)> {
    let (inspection, current) = inspect::snapshot(args)?;
    let count = |key: &str| inspection[key].as_array().map_or(0, Vec::len) as u64;
    let issues = count("issues");
    let warnings = count("warnings");
    let status = if issues > 0 {
        Doctor::IssuesFound
    } else if count("components") == 0 {
        Doctor::Untracked
    } else if observed.lock.is_some_and(|lock| lock != current) || !observed.consistent {
        Doctor::NotChecked
    } else {
        Doctor::Ok
    };
    let report = &inspection["mergeBases"];
    let bases = if matches!(status, Doctor::Untracked | Doctor::NotChecked) {
        Bases::NotChecked
    } else if report["ready"] != true {
        Bases::NotReady
    } else if report["verified"] != report["total"] {
        Bases::NotChecked
    } else {
        Bases::Ready
    };
    Ok((
        Health {
            status,
            issues,
            warnings,
        },
        bases,
    ))
}

pub fn collect(
    index: usize,
    root: &Path,
    registry: &str,
    candidate: &Path,
    options: &Invocation,
) -> (Option<String>, Summary) {
    let (mut update, mut doctor) = Invocation::checkout(root, registry, candidate, options.offline);
    update.extensions = options.extensions;
    doctor.extensions = options.extensions;
    let mut observed=observe(&update).unwrap_or_else(|e|{
        options.ui().notify(Notice::ReviewRow(index,"Preview failed. Check the installed registry and run regpick help update in the checkout."));
        let outcome=if e.details.as_ref().and_then(|d|d["conflicts"].as_array()).is_some_and(|v|!v.is_empty()){
            Outcome::DependencyConflict
        }else{Outcome::Failed};
        Observation{
            summary:Summary{version:4,candidate:Candidate{version:3,outcome,..Candidate::default()},..Summary::default()},
            consistent:true,..Observation::default()
        }
    });
    match inspect_project(&doctor, &observed) {
        Ok((health, bases)) => {
            observed.summary.candidate.doctor = health;
            observed.summary.bases = bases;
        }
        Err(_) => {
            options.ui().notify(Notice::ReviewRow(
                index,
                "Project inspection failed. Run regpick doctor --bases in the checkout.",
            ));
            observed.summary.candidate.doctor.status = Doctor::Failed;
        }
    }
    (
        observed.source,
        observed.summary.checked().unwrap_or_default(),
    )
}
