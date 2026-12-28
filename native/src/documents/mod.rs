//! One immutable snapshot and at most one checked write per document.
//! The readers supply evidence. Verified policy determines which edits
//! are authorized. Inspection and conflict reports never enter a writer.
use crate::output;
mod css;
mod decision;
mod edit;
mod index;
mod question;
pub use question::{Answers, Question, Resolution};
mod json;
pub mod model;
pub(crate) use json::Editor as JsonEditor;

use crate::cli::field;
use crate::error::{Error, Result};
use crate::hash::digest;
use crate::layout::Layout;
use crate::state::State;
use crate::transaction::{Mutation, Target};
use decision::{Answer, Decision};
use edit::Observation;
pub use index::{Review, Scope};
use model::Field;
use regpick_policy::MemberAction;
use serde_json::{Value, json};
use std::path::Path;

enum Editor<'a> {
    Json(json::Editor<'a>),
    Css(css::Editor<'a>),
}

impl Editor<'_> {
    fn lookup(&mut self, field: Field<'_>) -> Result<Observation<'_>> {
        match (self, field) {
            (Self::Json(doc), Field::Json(pointer)) => Ok(doc.lookup(pointer)),
            (Self::Css(doc), Field::Css(s, n)) => doc.lookup(s, n),
            _ => Err(Error::validation("Inconsistent document types.")),
        }
    }
    fn change(&mut self, field: Field<'_>, value: Option<String>) -> Result<()> {
        match (self, field) {
            (Self::Json(doc), Field::Json(pointer)) => doc.change(pointer, value),
            (Self::Css(doc), Field::Css(s, n)) => doc.change(s, n, value),
            _ => Err(Error::validation("Inconsistent document types.")),
        }
    }
    fn render(self) -> Result<String> {
        match self {
            Self::Json(doc) => doc.render(),
            Self::Css(doc) => doc.render(),
        }
    }
}

#[derive(Default)]
pub struct Documents {
    pub changes: Vec<Value>,
    pub questions: Vec<Question>,
    pub decisions: Vec<Value>,
    pub skip: Option<String>,
    ownership: Vec<Management>,
}

struct Management {
    css: bool,
    record: usize,
    slot: usize,
    managed: bool,
}

impl Documents {
    pub fn plan(
        root: &Path,
        previous: &State,
        next: &State,
        scope: Scope<'_>,
        layout: &Layout,
        targets: &mut Vec<Target>,
    ) -> Result<Self> {
        let mut result = Self::default();
        let mut applied = 0;
        let drift =
            || Error::validation("Shared document changed during review. Restart the update.");
        for (path, members) in index::groups(previous, next, scope)? {
            let css = path.ends_with(".css");
            let resource = if css { "stylesheet" } else { "json" };
            let released;
            let location = match layout.locations.get(path) {
                Some(dest) => Some(dest),
                None => {
                    released = crate::paths::locate(root, path)?;
                    Some(&released)
                }
            };
            let invalid = || {
                let label = if css {
                    "cssVars requires an existing project stylesheet"
                } else {
                    "jsonProperties requires an existing project JSON file"
                };
                Error::validation(format!("{label} without symlinks: {path}"))
            };
            let dest = location
                .filter(|loc| {
                    loc.resolved == root.join(path) && !loc.special && loc.blocked_by.is_none()
                })
                .ok_or_else(invalid)?;
            let bytes = dest.read()?.ok_or_else(invalid)?;
            let text = std::str::from_utf8(&bytes).map_err(|_| {
                let label = if css {
                    "stylesheet for cssVars"
                } else {
                    "JSON document"
                };
                Error::validation(format!("Cannot parse UTF-8 {label}: {path}"))
            })?;
            let mut editor = if css {
                Editor::Css(css::Editor::parse(path, text)?)
            } else {
                Editor::Json(json::Editor::parse(path, text)?)
            };
            let hash = digest(&bytes);
            let mut edited = false;
            for (key, member) in members {
                let question = Decision {
                    path,
                    key,
                    member: &member,
                    local: editor.lookup(key)?,
                };
                let mut decision = question.automatic();
                if member.disagreement || decision.action == MemberAction::Conflict {
                    let id = question.id(&hex::encode(hash));
                    match scope.review() {
                        Review::Strict => return Err(question.error()),
                        Review::Conflicts => {
                            result.questions.push(question.question(scope, id));
                            continue;
                        }
                        Review::Resolved(answers) => {
                            let choice = answers.get(&id).ok_or_else(drift)?;
                            if member.disagreement {
                                return Err(drift());
                            }
                            applied += 1;
                            decision = question.resolve(*choice);
                        }
                        Review::Interactive => match question.ask(scope)? {
                            Answer::Choose(answer) => {
                                result.decisions.push(json!({"id":id,"choice":answer}));
                                decision = question.resolve(answer);
                            }
                            Answer::Skip(key) => {
                                result.decisions.push(json!({"id":question::skip_id(&id,&key),"choice":"skip-component"}));
                                result.skip = Some(key);
                                return Ok(result);
                            }
                        },
                    }
                }
                if decision.action == MemberAction::Conflict {
                    return Err(question.error());
                }
                for claim in &member.proposed {
                    if claim.managed != decision.managed {
                        result.ownership.push(Management {
                            css,
                            record: claim.record,
                            slot: claim.slot,
                            managed: decision.managed,
                        });
                    }
                }
                let mut row = question.report(decision.action);
                let raw = question.local.raw.unwrap_or_default();
                match decision.action {
                    MemberAction::Delete => {
                        row["diff"] = format!("- {raw}").into();
                        editor.change(key, None)?;
                        edited = true;
                    }
                    MemberAction::Create | MemberAction::Replace => {
                        let content = question.incoming();
                        row["diff"] = if question.local.raw.is_some() {
                            format!("- {raw}\n+ {content}")
                        } else {
                            format!("+ {content}")
                        }
                        .into();
                        editor.change(key, Some(content))?;
                        edited = true;
                    }
                    _ => {}
                }
                result.changes.push(row);
            }
            if scope.review() == Review::Conflicts || matches!(scope, Scope::Inspect) {
                continue;
            }
            let mutation = if edited {
                let content = editor.render()?;
                if content != text {
                    Mutation::Write(content.into())
                } else {
                    Mutation::Check
                }
            } else {
                Mutation::Check
            };
            targets.push(Target {
                path: path.to_owned(),
                resolved: dest.resolved.clone(),
                external: false,
                before: Some(hash),
                resource,
                mutation,
            });
        }
        if let Review::Resolved(answers) = scope.review()
            && answers.len() != applied
        {
            return Err(drift());
        }
        Ok(result)
    }

    pub fn reconcile(&self, next: &mut State) {
        for update in &self.ownership {
            let record = &mut next.components[update.record];
            if update.css {
                record.css_variables.as_mut().expect("indexed variable")[update.slot].managed =
                    update.managed;
            } else {
                record.json_properties.as_mut().expect("indexed property")[update.slot].managed =
                    update.managed;
            }
        }
    }

    pub fn attach(&self, result: &mut Value, diff: bool) {
        for change in &self.changes {
            let key = if change["pointer"].is_string() {
                "jsonProperties"
            } else {
                "cssVariables"
            };
            if result.get(key).is_none() {
                result[key] = Value::Array(vec![]);
            }
            let mut row = change.clone();
            if !diff {
                row.as_object_mut()
                    .expect("member change")
                    .swap_remove("diff");
            }
            result[key].as_array_mut().expect("member list").push(row);
        }
    }

    pub fn drift(self) -> impl Iterator<Item = Value> {
        self.changes
            .into_iter()
            .filter(|c| c["action"] == "keep_modified")
            .map(|mut c| {
                c.as_object_mut()
                    .expect("member change")
                    .swap_remove("action");
                c["code"] = if c["pointer"].is_string() {
                    "json_property_drift"
                } else {
                    "css_variable_drift"
                }
                .into();
                c
            })
    }

    pub fn show(&self, diff: bool) {
        render(self.changes.iter(), diff);
    }
}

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
