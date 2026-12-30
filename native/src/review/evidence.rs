//! Convert a versioned observation to one of the public, redacted
//! review artifacts. Neither caller-provided counts nor a successful
//! compiler result can override contradictory file or inspection evidence.
use super::model::{
    Candidate, Counts, Health, MAX_SAFE, Outcome, Provenance, Revision, Scope, Summary,
};
use super::schema::{self, items, text};
use super::{compiler, inspection, provenance};
use crate::registry::shadcn::external_id;
use crate::selection::qualified;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

pub(super) fn writes_document(item: &Value) -> bool {
    matches!(text(&item["action"]), "create" | "replace" | "delete")
}

fn length(value: &Value) -> u64 {
    items(value).len() as u64
}

fn empty(outcome: Outcome) -> Candidate {
    Candidate {
        version: 3,
        outcome,
        ..Candidate::default()
    }
}

fn count_files(files: &Value, counts: &mut Counts) -> bool {
    let (mut created, mut modified, mut conflicts) = (0u64, 0u64, 0u64);
    for f in items(&files["details"]) {
        if f.get("mergeIssue").is_some() && f["action"] != "conflict" {
            return false;
        }
        match text(&f["action"]) {
            "create" => created += 1,
            "replace" => modified += 1,
            "merge" => {
                modified += 1;
                counts.merges += 1;
            }
            "conflict" => {
                conflicts += 1;
                counts.missing_bases += u64::from(f["mergeIssue"] == "missing_base");
            }
            "untrack" => counts.detached += 1,
            "preserve" | "sync" => {}
            _ => return false,
        }
    }
    counts.writes += created + modified;
    counts.conflicts += conflicts;
    files["created"] == created && files["modified"] == modified && files["conflicts"] == conflicts
}

fn summarize(input: &Value, separate: bool) -> Candidate {
    let unknown = || empty(Outcome::NotChecked);
    let packages =
        length(&input["packages"]["dependencies"]) + length(&input["packages"]["devDependencies"]);
    if !separate && let Some(outcome) = compiler::combined(input, packages) {
        return empty(outcome);
    }
    let candidate_id = input["candidateId"].as_str().map(String::from);
    if (candidate_id.is_some() && input.get("planId").is_some())
        || (candidate_id.is_none() && input.get("externalDependencies").is_some())
    {
        return unknown();
    }
    let components = length(&input["components"]);
    let scope = scope(input);
    let current = input["reason"] == "no_updates";
    if scope
        .as_ref()
        .is_some_and(|s| !s.valid(components, current))
    {
        return unknown();
    }
    let mut summary = Candidate {
        candidate_id,
        scope,
        ..empty(Outcome::Current)
    };
    let documents = items(&input["cssVariables"])
        .iter()
        .chain(items(&input["jsonProperties"]));
    if input["status"] == "up_to_date" {
        if components != 0
            || documents.count() != 0
            || length(&input["skipped"]) > 0
            || input.get("planId").is_some()
            || packages > 0
            || length(&input["warnings"]) > 0
        {
            return unknown();
        }
        if input["reason"] == "no_components" {
            return empty(Outcome::Untracked);
        }
        return if current { summary } else { unknown() };
    }
    if components == 0 || input.get("reason").is_some() {
        return unknown();
    }
    let mut counts = Counts {
        components,
        packages,
        warnings: length(&input["warnings"]),
        ..Counts::default()
    };
    for change in items(&input["components"]) {
        if !count_files(&change["files"], &mut counts) {
            return unknown();
        }
    }
    counts.writes += documents
        .filter(|d| writes_document(d))
        .map(|d| text(&d["path"]))
        .collect::<HashSet<_>>()
        .len() as u64;
    summary.outcome = if counts.missing_bases > 0 {
        Outcome::MissingBase
    } else if counts.conflicts > 0 {
        Outcome::Conflict
    } else if counts.merges > 0 {
        Outcome::Merge
    } else {
        Outcome::Ready
    };
    summary.counts = counts;
    summary
}

fn scope(input: &Value) -> Option<Scope> {
    let s = &input["scope"];
    let components = s["components"].as_u64()?;
    let registries = s["registries"].as_u64()?;
    (components <= MAX_SAFE && registries <= MAX_SAFE).then_some(Scope {
        components,
        registries,
    })
}

fn update(input: &Value, separate: bool) -> (Candidate, Option<&Value>) {
    if input["schemaVersion"] == 1 {
        if input["status"] == "error" {
            let error = &input["error"];
            let details = &error["details"];
            let outcome = if schema::dependency_conflict(&details["conflicts"]) {
                Outcome::DependencyConflict
            } else if error["code"] == "ValidationError"
                && error["message"].is_string()
                && details["reason"] == "no_components"
                && details.as_object().is_some_and(|fields| fields.len() == 1)
            {
                Outcome::Untracked
            } else {
                Outcome::Failed
            };
            return (empty(outcome), None);
        }
        if schema::update(input) {
            return (summarize(input, separate), Some(input));
        }
    }
    (empty(Outcome::NotChecked), None)
}

fn external(input: &Value, summary: &mut Candidate) -> bool {
    let Some(id) = &summary.candidate_id else {
        return false;
    };
    let Some(entries) = input["externalDependencies"].as_array() else {
        return false;
    };
    let mut namespaces = HashSet::new();
    for entry in entries {
        let name = text(&entry["name"]);
        let Some((namespace, _)) = qualified(name) else {
            return false;
        };
        let identity = external_id(id, name);
        if entry["id"] != identity {
            return false;
        }
        let revision = if entry["status"] == "resolved" {
            namespaces.insert(namespace);
            Some(text(&entry["revision"]).to_owned())
        } else {
            if entry.get("revision").is_some() || entry.get("version").is_some() {
                return false;
            }
            None
        };
        summary.external_dependencies.push(Revision {
            id: identity,
            revision,
        });
    }
    if !summary
        .scope
        .as_ref()
        .is_some_and(|s| s.registries == namespaces.len() as u64 + 1)
        || !summary.externals_valid()
    {
        return false;
    }
    summary
        .external_dependencies
        .sort_unstable_by(|a, b| a.id.cmp(&b.id));
    true
}

fn candidate(mut result: Candidate, plan: Option<&Value>, doctor: Health) -> Candidate {
    if !result.outcome.compared() {
        result = empty(result.outcome);
    } else if !plan.is_some_and(|plan| external(plan, &mut result)) {
        result = empty(Outcome::NotChecked);
    }
    result.doctor = doctor;
    result
}

/// v1 counts and upstream outcome. This version has no doctor evidence.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSummary {
    pub version: u8,
    pub outcome: Outcome,
    pub candidate_id: Option<String>,
    #[serde(flatten)]
    pub counts: Counts,
}

/// v2 includes project health, but cannot establish external revisions.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub version: u8,
    pub outcome: Outcome,
    pub candidate_id: Option<String>,
    #[serde(flatten)]
    pub counts: Counts,
    pub doctor: Health,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
}

/// Redact a v1 CLI update result for a collector.
pub fn summarize_update(input: &Value) -> UpdateSummary {
    let (row, _) = update(input, false);
    UpdateSummary {
        version: 1,
        outcome: row.outcome,
        candidate_id: row.candidate_id,
        counts: row.counts,
    }
}

/// Combine update and doctor results without forwarding local diagnostics.
pub fn summarize_project(input: &Value, doctor: &Value) -> ProjectSummary {
    let (row, plan) = update(input, false);
    ProjectSummary {
        version: 2,
        outcome: row.outcome,
        candidate_id: row.candidate_id,
        counts: row.counts,
        doctor: inspection::inspect(doctor, plan).0,
        scope: if row.outcome == Outcome::NotChecked {
            None
        } else {
            scope(input)
        },
    }
}

/// Include checked revision identifiers for a v3 release comparison.
pub fn summarize_candidate(input: &Value, doctor: &Value) -> Candidate {
    let (row, plan) = update(input, false);
    candidate(row, plan, inspection::inspect(doctor, plan).0)
}

/// Local diagnostic projection. This can include paths, sources and names.
/// Use [summarize_provenance] when exporting evidence from a project.
pub fn review_provenance(input: &Value) -> Option<Value> {
    let (row, plan) = update(input, false);
    if !row.outcome.compared() {
        return None;
    }
    provenance::local(plan?)
}

/// Return opaque plugin identifiers and revisions for a collector.
pub fn summarize_provenance(input: &Value) -> Option<Provenance> {
    let (row, plan) = update(input, false);
    if !row.outcome.compared() {
        return None;
    }
    provenance::summarize(plan?)
}

/// Produce a v4 artifact for [super::evaluate_readiness]. The base, type
/// and plugin checks remain independent of the upstream comparison.
pub fn summarize_readiness(input: &Value, doctor: &Value) -> Summary {
    let (row, plan) = update(input, true);
    let (health, bases) = inspection::inspect(doctor, plan);
    let typecheck = plan.map(compiler::separate).unwrap_or_default();
    let provenance = plan
        .filter(|_| row.outcome.compared())
        .and_then(provenance::summarize);
    Summary {
        version: 4,
        candidate: candidate(row, plan, health),
        bases,
        typecheck,
        provenance,
    }
}
