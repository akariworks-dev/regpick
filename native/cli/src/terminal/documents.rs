use crate::cli::field;
use crate::error::Result;
use crate::output;
use crate::prompt;
use regpick_core::interaction::Resolution;
use regpick_core::interaction::{DocumentAnswer as Answer, DocumentReview};
use serde_json::Value;
pub fn render<'a>(rows: impl IntoIterator<Item = &'a Value>, diff: bool) {
    for row in rows {
        let text = |key: &str| field(row[key].as_str().unwrap_or_default());
        let key = if row["pointer"].is_string() {
            text("pointer")
        } else {
            format!("{} {}", text("selector"), text("name"))
        };
        output::line!("  {} {} {}", text("action"), text("path"), key);
        if diff && let Some(patch) = row["diff"].as_str() {
            output::line!("{}", crate::prompt::text(patch));
        }
    }
}

pub fn render_report(report: &Value) {
    for name in ["cssVariables", "jsonProperties"] {
        if let Some(rows) = report[name].as_array() {
            render(rows.iter(), true);
        }
    }
}

pub fn ask(review: DocumentReview<'_>) -> Result<Answer> {
    #[derive(Clone, PartialEq, Eq)]
    enum Choice<'a> {
        Local,
        Registry,
        Skip(&'a str),
        Abort,
    }
    let owners = &review.owners;
    output::line!(
        "{} · {} · Owners: {}",
        field(review.path),
        field(&review.key),
        field(&owners.join(", "))
    );
    let structured = review.structured;
    let mut choices = vec![];
    if !review.question.allow_local {
        output::line!("Owners require different values. Select compatible components together.");
    } else {
        let value = if structured {
            "(object or array)"
        } else {
            review.local.unwrap_or("(missing)")
        };
        output::line!("Local: {}", field(value));
        choices.push((
            Choice::Local,
            if review.local.is_some() {
                "Keep local value"
            } else {
                "Keep missing"
            },
            "Leave this member unmanaged",
        ));
        if structured {
            output::line!("A scalar cannot replace a local object or array.");
        } else if !review.question.allow_registry {
            output::line!("Create the missing parent object before restoring this property.");
        } else {
            output::line!(
                "Registry: {}",
                field(review.incoming.as_deref().expect("allowed registry value"))
            );
            choices.push((
                Choice::Registry,
                "Accept registry value",
                "Regpick will manage this member",
            ));
        }
    }
    let labels = review
        .question
        .owners
        .iter()
        .map(|entry| {
            let owner = entry.owner.as_str();
            (owner, format!("Skip component {owner}"))
        })
        .collect::<Vec<_>>();
    choices.extend(labels.iter().map(|(owner, label)| {
        (
            Choice::Skip(owner),
            label.as_str(),
            "Also skip components that require it",
        )
    }));
    choices.push((Choice::Abort, "Cancel", "Leave all project files untouched"));
    match prompt::select("Resolve shared document conflict", &choices)? {
        Choice::Abort => Err(prompt::cancelled("Shared document changes cancelled.")),
        Choice::Skip(owner) => Ok(Answer::Skip(owner.to_owned())),
        Choice::Registry => Ok(Answer::Choose(Resolution::Registry)),
        Choice::Local => Ok(Answer::Choose(Resolution::Local)),
    }
}
