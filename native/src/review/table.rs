//! Release report rendering. Only trusted roster labels and validated
//! digests may enter a code span. A short digest is used only if unique.
use super::approval::Finding;
use super::markdown::label;
use super::model::{Counts, Doctor, Health, Outcome};
use super::release::{self, External, Report, Row};
use crate::error::{Error, Result};
use crate::hash;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fmt::Write;

fn decision(status: Outcome) -> (&'static str, &'static str) {
    match status {
        Outcome::Current => ("Current", "No update needed"),
        Outcome::Ready => ("Update available", "Review the plan"),
        Outcome::Merge => ("Merge available", "Check preserved edits"),
        Outcome::Conflict => ("File conflict", "Resolve local edits"),
        Outcome::MissingBase => ("Missing base", "Restore the verified original"),
        Outcome::DependencyConflict => ("Package conflict", "Review package requirements"),
        Outcome::Untracked => ("Untracked", "Verify the installation with track"),
        Outcome::Failed => ("Check failed", "Inspect the project check"),
        Outcome::NotChecked => ("Not assessed", "Run the project check"),
        Outcome::WrongCandidate => ("Different release", "Check the requested candidate"),
    }
}

fn count(n: u64, unit: &str) -> String {
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}

fn impact(counts: &Counts) -> String {
    let labels = [
        (counts.components, "component"),
        (counts.writes, "write"),
        (counts.merges, "merge"),
        (counts.conflicts, "conflict"),
        (counts.detached, "detached path"),
        (counts.packages, "package"),
        (counts.warnings, "warning"),
    ]
    .into_iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, label)| count(n, label))
    .collect::<Vec<_>>();
    if labels.is_empty() {
        "None".into()
    } else {
        labels.join(", ")
    }
}

fn doctor(health: Option<&Health>) -> String {
    let Some(health) = health else {
        return "Not assessed".into();
    };
    let mut result = match health.status {
        Doctor::Ok => "Passed".into(),
        Doctor::IssuesFound => count(health.issues, "issue"),
        Doctor::Untracked => "Untracked".into(),
        Doctor::Failed => "Check failed".into(),
        Doctor::NotChecked => "Not assessed".into(),
    };
    if health.warnings != 0 {
        write!(result, ", {}", count(health.warnings, "warning")).unwrap();
    }
    result
}

#[derive(Default)]
struct Prefixes<'a>(HashMap<&'a str, Option<&'a str>>);

fn invalid() -> Error {
    Error::validation("Invalid release report.")
}

impl<'a> Prefixes<'a> {
    fn remember(&mut self, digest: &'a str) -> Result<()> {
        hash::parse(digest).ok_or_else(invalid)?;
        let slot = self.0.entry(&digest[..12]).or_insert(Some(digest));
        if *slot != Some(digest) {
            *slot = None;
        }
        Ok(())
    }

    fn collect(rows: &'a [Row]) -> Result<Self> {
        let mut prefixes = Self::default();
        for row in rows {
            for entry in row.external.iter().flat_map(|x| &x.problems) {
                prefixes.remember(&entry.id)?;
                if let Some(revision) = &entry.revision {
                    prefixes.remember(revision)?;
                }
            }
            for id in row.approval.iter().flatten().filter_map(Finding::id) {
                prefixes.remember(id)?;
            }
        }
        Ok(prefixes)
    }

    fn display<'b>(&self, digest: &'b str) -> &'b str {
        let prefix = &digest[..12];
        if self.0.get(prefix) == Some(&Some(digest)) {
            prefix
        } else {
            digest
        }
    }

    fn approval(&self, f: &Finding) -> String {
        let code = match f {
            Finding::MissingApproval => "missing_approval",
            Finding::WrongProfile => "wrong_profile",
            Finding::NotChecked => "not_checked",
            Finding::Changed { .. } => "changed",
            Finding::Missing { .. } => "missing",
            Finding::Retained { .. } => "retained",
            Finding::Unexpected { .. } => "unexpected",
        };
        match f.id() {
            Some(id) => format!("{code} `{}`", self.display(id)),
            None => code.into(),
        }
    }

    fn external(&self, external: Option<&External>, actions: &mut Vec<String>) -> String {
        let Some(data) = external else {
            return "Not assessed".into();
        };
        if data.count == 0 {
            return "None".into();
        }
        if data.problems.is_empty() {
            return format!("{} checked", data.count);
        }
        let mut details = data
            .problems
            .iter()
            .take(3)
            .map(|r| {
                let id = self.display(&r.id);
                if let Some(revision) = &r.revision {
                    format!("`{id}` at `{}`", self.display(revision))
                } else {
                    format!("`{id}` retained")
                }
            })
            .collect::<Vec<_>>();
        let count = data.problems.len() - details.len();
        if count > 0 {
            details.push(format!("+{count} more"));
        }
        let retained = data.problems.iter().any(|r| r.revision.is_none());
        let mismatch = data.problems.iter().any(|r| r.revision.is_some());
        actions.push(
            match (retained, mismatch) {
                (true, true) => "Compare revisions and check retained items",
                (true, false) => "Check retained items",
                _ => "Compare external revisions",
            }
            .into(),
        );
        details.join(", ")
    }
}

fn row(out: &mut String, prefixes: &Prefixes<'_>, report: &Report, item: &Row) {
    let (status, action) = decision(item.status);
    let mut project = label(&item.project);
    if let Some(profile) = &item.profile {
        write!(project, " · {}", label(profile)).unwrap();
    }
    let mut fields = vec![project, label(&item.owner)];
    let upstream = match &item.scope {
        Some(s) => format!(
            "{status} ({}, {} {})",
            count(s.components, "component"),
            s.registries,
            if s.registries == 1 {
                "registry"
            } else {
                "registries"
            }
        ),
        None => status.into(),
    };
    fields.push(upstream);
    if report.require_doctor {
        fields.push(doctor(item.health.as_ref()));
    }
    let mut actions = vec![];
    if item.status != Outcome::Current {
        actions.push(
            if !item.legacy {
                action
            } else if report.external.is_some() {
                "Export a v3 candidate summary"
            } else {
                "Export a v2 project summary"
            }
            .into(),
        );
    }
    if let Some(findings) = &item.approval
        && !findings.is_empty()
    {
        let text = findings
            .iter()
            .take(3)
            .map(|f| prefixes.approval(f))
            .collect::<Vec<_>>()
            .join(", ");
        actions.push(format!("Review approval ({text})"));
    }
    if report.external.is_some() {
        fields.push(prefixes.external(item.external.as_ref(), &mut actions));
    }
    if report.require_doctor && !item.health.as_ref().is_some_and(|h| h.status == Doctor::Ok) {
        actions.push("Run regpick doctor".to_owned());
    }
    fields.push(
        if item.reviewed && item.status != Outcome::DependencyConflict {
            impact(&item.counts)
        } else {
            "Unknown".into()
        },
    );
    fields.push(if actions.is_empty() {
        action.into()
    } else {
        actions.join(" · ")
    });
    writeln!(out, "| {} |", fields.join(" | ")).unwrap();
}

fn render(report: &Report) -> Result<String> {
    let prefixes = Prefixes::collect(&report.rows)?;
    let total = report.rows.len();
    let awaiting = total.checked_sub(report.passed).ok_or_else(invalid)?;
    let mut out = format!(
        "## Regpick update review\n\n**{} of {total} assessed** · {} current upstream",
        report.assessed, report.current
    );
    if report.require_doctor {
        write!(out, " · {} passed doctor", report.passed_doctor).unwrap();
    }
    writeln!(out, " · {awaiting} awaiting review\n").unwrap();
    if let Some(id) = &report.candidate {
        hash::parse(id).ok_or_else(invalid)?;
        writeln!(out, "Candidate `{id}`\n").unwrap();
    }
    if let Some(c) = &report.external {
        writeln!(
            out,
            "External dependencies · {} shared · {} with different revisions · {} retained\n",
            c.shared, c.different, c.retained
        )
        .unwrap();
        out.push_str("| Project | Owner | Upstream | Doctor | External items | Proposed changes | Next step |\n| --- | --- | --- | --- | --- | --- | --- |\n");
    } else if report.require_doctor {
        out.push_str("| Project | Owner | Upstream | Doctor | Proposed changes | Next step |\n| --- | --- | --- | --- | --- | --- |\n");
    } else {
        out.push_str("| Project | Owner | Upstream | Proposed changes | Next step |\n| --- | --- | --- | --- | --- |\n");
    }
    for item in &report.rows {
        row(&mut out, &prefixes, report, item);
    }
    out.push('\n');
    if let Some(c) = &report.external
        && (c.different > 0 || c.retained > 0)
    {
        out.push_str("Match the item codes to the local `regpick update --candidate` output.");
        if c.retained > 0 {
            out.push_str(" Retained items were excluded from the check.");
        }
        out.push_str("\n\n");
    }
    out.push_str(if report.require_doctor {"Doctor checks tracked files, portable bases and package declarations. Run build and runtime tests separately.\n"}
        else {"This report checks upstream changes only. Run regpick doctor separately for local project issues.\n"});
    out.push_str("Counts describe proposed changes. A conflict blocks the whole update. Review source diffs in each project.\n");
    Ok(out)
}

pub fn render_markdown(input: Value) -> Result<String> {
    let report: Report = serde_json::from_value(input).map_err(|_| invalid())?;
    if !report.consistent() {
        return Err(invalid());
    }
    render(&report)
}

pub fn review_table(rows: Vec<Value>, candidate: Option<String>, options: Value) -> Result<Value> {
    let report = release::evaluate(rows, candidate, options)?;
    let mut result = json!({"ok":report.ok,"assessed":report.assessed,"current":report.current,"passedDoctor":report.passed_doctor,"total":report.total,"markdown":render(&report)?});
    if let Some(external) = report.external {
        result["external"] = json!(external);
        result["differentExternalIds"] = json!(report.different_external_ids);
    }
    Ok(result)
}
