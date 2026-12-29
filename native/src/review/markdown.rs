use super::assess::{Blocker, Report, Row};
use super::model::{Doctor, Outcome};
use regex::Regex;
use regpick_policy::Readiness;
use serde::Serialize;
use std::fmt::Write;
use std::sync::LazyLock;

pub(super) fn label(value: &str) -> String {
    static EXCLUDED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[^\p{L}\p{M}\p{N}.@_/-]+").unwrap());
    // Bound a code span in UTF-16 units and never truncate a scalar value.
    let clean = EXCLUDED.replace_all(value, " ");
    let mut budget = 90usize;
    let text: String = clean
        .trim()
        .chars()
        .take_while(|c| {
            if let Some(next) = budget.checked_sub(c.len_utf16()) {
                budget = next;
                true
            } else {
                false
            }
        })
        .collect();
    format!("`{}`", if text.is_empty() { "unknown" } else { &text })
}

fn name(code: impl Serialize) -> String {
    serde_json::to_value(code)
        .expect("status code")
        .as_str()
        .expect("string code")
        .into()
}

fn action(blocker: &Blocker) -> &'static str {
    match blocker {
        Blocker::Candidate => "Check candidate and report version",
        Blocker::Doctor => "Run doctor",
        Blocker::Bases => "Check portable originals and HEAD",
        Blocker::Types => "Check TypeScript",
        Blocker::Plugins => "Collect plugin evidence",
        Blocker::Drift => "Align shared plugin versions",
        Blocker::Conflict => "Resolve file conflicts",
        Blocker::MissingBase => "Restore merge bases",
        Blocker::Dependencies => "Resolve dependency conflicts",
        Blocker::External => "Review external revisions",
        Blocker::Approval => "Review revision approval",
        Blocker::Failed => "Inspect failed check",
    }
}

fn display(out: &mut String, row: &Row) {
    let mut project = label(&row.project);
    if let Some(profile) = &row.profile {
        project.push_str(" · ");
        project.push_str(&label(profile));
    }
    let status = if row.status == Outcome::Ready {
        "changes".into()
    } else {
        name(row.status)
    };
    let plugins = if !row.different_plugin_ids.is_empty() {
        format!("{} different", row.different_plugin_ids.len())
    } else {
        row.plugin_count
            .map_or_else(|| "not_checked".into(), |n| n.to_string())
    };
    let action = if row.status == Outcome::NotChecked && row.doctor == Doctor::NotChecked {
        "Collect a complete v4 summary".into()
    } else if row.blockers.is_empty() {
        if row.decision == Readiness::Current {
            "None".into()
        } else {
            "Review the plan".into()
        }
    } else {
        row.blockers
            .iter()
            .map(action)
            .collect::<Vec<_>>()
            .join(" · ")
    };
    writeln!(
        out,
        "| {project} | {} | {} | {status} | {} | {} | {} | {plugins} | {action} |",
        label(&row.owner),
        match row.decision {
            Readiness::Current => "current",
            Readiness::Ready => "ready",
            Readiness::Blocked => "blocked",
            Readiness::Incomplete => "incomplete",
        },
        name(row.doctor),
        name(row.bases),
        name(row.typecheck)
    )
    .unwrap();
}

pub fn render(report: &Report, limit: Option<usize>) -> String {
    let mut out = format!(
        "## Regpick candidate readiness\n\nCandidate `{}`\n\n**{} ready for review** · {} current · {} blocked · {} incomplete\n\n",
        report.candidate, report.ready, report.current, report.blocked, report.incomplete
    );
    out.push_str("| Project | Owner | Decision | Update | Doctor | Bases | TypeScript | Plugins | Next step |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n");
    if let Some(n) = limit.filter(|n| *n < report.total) {
        let urgent = |r: &&Row| matches!(r.decision, Readiness::Blocked | Readiness::Incomplete);
        for row in report
            .rows
            .iter()
            .filter(urgent)
            .chain(report.rows.iter().filter(|r| !urgent(r)))
            .take(n)
        {
            display(&mut out, row);
        }
        writeln!(out,"\nShowing {n} of {} applications. Blocked and incomplete applications appear first. Totals include all applications.",report.total).unwrap();
    } else {
        for row in &report.rows {
            display(&mut out, row);
        }
    }
    out.push_str("\nReady means the proposed changes passed the requested checks. Review the diff and run application tests before applying them.\n");
    out
}
