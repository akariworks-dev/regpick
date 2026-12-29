use super::Resolution;
use super::edit::Observation;
use super::index::{Member, Scope};
use super::model::{Field, Scalar};
use crate::error::{Error, Result};
use regpick_policy::{MemberAction, MemberDecision, MemberFacts, decide_member};
use serde_json::{Value, json};

impl Scalar<'_> {
    pub fn content(self, key: Field<'_>) -> String {
        match (self, key) {
            (Self::Json(Value::Number(n)), _) => ryu_js::Buffer::new()
                .format_finite(n.as_f64().expect("finite JSON"))
                .to_owned(),
            (Self::Json(v), _) => v.to_string(),
            (Self::Css(value), Field::Css(_, name)) => format!("{name}: {value};"),
            _ => unreachable!("field and value kinds agree"),
        }
    }
}

pub struct Decision<'a, 'b> {
    pub path: &'a str,
    pub key: Field<'a>,
    pub member: &'b Member<'a>,
    pub local: Observation<'b>,
}

pub enum Answer {
    Choose(Resolution),
    Skip(String),
}

impl Decision<'_, '_> {
    pub fn automatic(&self) -> MemberDecision {
        let old = self.member.previous.first();
        let new = self.member.proposed.first();
        let managed = old.is_some_and(|c| c.managed);
        let matches = |v: Scalar<'_>| !self.local.important && self.local.value == Some(v);
        let matches_old = old.is_some_and(|c| matches(c.value));
        decide_member(MemberFacts {
            previous: self.member.previous.len(),
            proposed: self.member.proposed.len(),
            was_managed: managed,
            owner_added: self.member.added,
            same_requirement: old.zip(new).is_some_and(|(o, n)| o.value == n.value),
            present: self.local.raw.is_some(),
            matches_old,
            raw_unchanged: managed
                && matches_old
                && old.is_some_and(|o| self.local.raw == Some(o.value.content(self.key).as_str())),
            matches_new: new.is_some_and(|c| matches(c.value)),
        })
    }

    pub fn report(&self, action: MemberAction) -> Value {
        let name = match action {
            MemberAction::Create => "create",
            MemberAction::Replace => "replace",
            MemberAction::Delete => "delete",
            MemberAction::KeepExisting => "keep_existing",
            MemberAction::KeepModified => "keep_modified",
            MemberAction::Preserve => "preserve",
            MemberAction::Release => "release",
            MemberAction::Share => "share",
            MemberAction::Conflict => unreachable!("blocked decisions cannot be applied"),
        };
        let mut row = json!({"path":self.path,"owners":self.member.owners(),"action":name});
        match self.key {
            Field::Json(pointer) => row["pointer"] = pointer.into(),
            Field::Css(selector, name) => {
                row["selector"] = selector.into();
                row["name"] = name.into();
            }
        }
        row
    }

    pub fn incoming(&self) -> String {
        self.member.proposed[0].value.content(self.key)
    }

    fn reason(&self) -> &'static str {
        if self.member.disagreement {
            "differing_requirements"
        } else if self.local.raw.is_none() {
            "missing"
        } else if self.local.important {
            "important"
        } else if self.member.previous.first().is_some_and(|c| c.managed) {
            "modified"
        } else {
            "local_value"
        }
    }

    pub fn conflict(&self) -> Value {
        let mut row =
            json!({"path":self.path,"owners":self.member.owners(),"reason":self.reason()});
        match self.key {
            Field::Json(pointer) => {
                row["kind"] = "json-property".into();
                row["pointer"] = pointer.into();
            }
            Field::Css(selector, name) => {
                row["kind"] = "css-variable".into();
                row["selector"] = selector.into();
                row["name"] = name.into();
                if let Some((line, column)) = self.local.position {
                    row["position"] = json!({"line":line,"column":column});
                }
            }
        }
        row
    }

    pub fn error(&self) -> Error {
        let path = self.path;
        match self.key {
            Field::Json(pointer) => Error::validation(format!(
                "Local JSON conflicts with jsonProperties at {path} {pointer}. Review the property before retrying. --overwrite does not replace local JSON."
            )),
            Field::Css(selector, name) => {
                let owners = self.member.owners().join(", ");
                let pos = self
                    .local
                    .position
                    .map(|(l, c)| format!(":{l}:{c}"))
                    .unwrap_or_default();
                let hint = match self.reason() {
                    "missing" => {
                        "The tracked declaration is missing. Check its history before restoring it."
                    }
                    "important" => {
                        "An !important declaration takes precedence. Review the local override."
                    }
                    "modified" => {
                        "The managed declaration was edited locally. Compare it with the recorded original."
                    }
                    _ => {
                        "This declaration belongs to the project. Reconcile its value with the requested token."
                    }
                };
                Error::validation(format!(
                    "Local CSS conflicts with cssVars at {path}{pos} {selector} {name} (required by {owners}). {hint} --overwrite does not replace local CSS."
                ))
            }
        }
    }

    pub fn ask(
        &self,
        scope: Scope<'_>,
        ui: &dyn crate::interaction::Interaction,
        id: &str,
    ) -> Result<Answer> {
        let question = self.question(scope, id.to_owned());
        let next = ui.document(crate::interaction::DocumentReview {
            question: &question,
            path: self.path,
            key: self.key.key(),
            owners: self.member.owners(),
            structured: self.structured(),
            local: self.local.raw,
            incoming: question.allow_registry.then(|| self.incoming()),
        })?;
        let valid = match &next {
            Answer::Choose(Resolution::Local) => question.allow_local,
            Answer::Choose(Resolution::Registry) => question.allow_registry,
            Answer::Skip(key) => question.owners.iter().any(|entry| entry.owner == *key),
        };
        if !valid {
            return Err(Error::validation("Unavailable document conflict answer."));
        }
        Ok(next)
    }
}
