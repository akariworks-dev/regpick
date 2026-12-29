//! Versions 1–3 fold a failed check into the update outcome. Version 4
//! preserves file conflicts and evaluates compiler evidence independently.
use super::model::{Outcome, Types};
use super::schema::{items, text};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

fn consistent(input: &Value) -> bool {
    let check = &input["typecheck"];
    match text(&check["status"]) {
        "no_changes" => {
            input["reason"] == "no_updates"
                && ["diagnosticCount", "diagnostics", "checkedFiles", "reason"]
                    .iter()
                    .all(|k| check.get(k).is_none())
        }
        "passed" => check.get("reason").is_none(),
        _ => true,
    }
}

fn clean(input: &Value) -> bool {
    let check = &input["typecheck"];
    check["diagnosticCount"] == 0
        && items(&check["diagnostics"]).is_empty()
        && items(&input["skipped"]).is_empty()
}

pub(super) fn combined(input: &Value, packages: u64) -> Option<Outcome> {
    let check = &input["typecheck"];
    match text(&check["status"]) {
        "failed" => Some(Outcome::Failed),
        "incomplete" => Some(Outcome::NotChecked),
        _ if !consistent(input) => Some(Outcome::NotChecked),
        "passed"
            if input["status"] != "updates_available"
                || check["checkedFiles"] == 0
                || !clean(input)
                || packages > 0 =>
        {
            Some(Outcome::NotChecked)
        }
        _ => None,
    }
}

pub(super) fn separate(input: &Value) -> Types {
    let check = &input["typecheck"];
    if !consistent(input) {
        return Types::NotChecked;
    }
    match text(&check["status"]) {
        "no_changes" => return Types::NoChanges,
        "failed" => return Types::Failed,
        "incomplete" => return Types::Incomplete,
        "passed" => {}
        _ => return Types::NotChecked,
    }
    if !clean(input)
        || items(&input["jsonProperties"])
            .iter()
            .any(super::evidence::writes_document)
    {
        return Types::NotChecked;
    }
    let mut paths = HashSet::new();
    for component in items(&input["components"]) {
        for file in items(&component["files"]["details"]) {
            if !matches!(text(&file["action"]), "create" | "replace" | "merge") {
                continue;
            }
            let path = text(&file["path"]);
            let extension = Path::new(path)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or_default();
            if extension.eq_ignore_ascii_case("css") {
                continue;
            }
            if !["ts", "cts", "mts", "tsx"]
                .iter()
                .any(|e| extension.eq_ignore_ascii_case(e))
                || !paths.insert(path)
            {
                return Types::NotChecked;
            }
        }
    }
    if !paths.is_empty() && check["checkedFiles"] == paths.len() {
        Types::Passed
    } else {
        Types::NotChecked
    }
}
