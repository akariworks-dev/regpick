//! Only identifiers and conflict metadata leave the engine. Document bytes,
//! incoming scalar values and unrelated properties stay in the planner.
use super::decision::Decision;
use super::index::{Claim, Scope};
use super::model::{Field, Scalar};
use crate::hash;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Resolution {
    Local,
    Registry,
}

pub type Answers = HashMap<String, Resolution>;

#[derive(Serialize)]
pub struct Owner {
    pub id: String,
    pub owner: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub conflict: Value,
    pub allow_local: bool,
    pub allow_registry: bool,
    pub owners: Vec<Owner>,
}

fn claims(side: &[Claim<'_>]) -> Value {
    Value::Array(
        side.iter()
            .map(|claim| {
                let owner = claim.owner;
                let managed = claim.managed;
                match claim.value {
                    Scalar::Json(value) => json!({"owner":owner,"value":value,"managed":managed}),
                    Scalar::Css(value) => {
                        let mut row = json!({"owner":owner,"value":value,"managed":managed});
                        if let Some(source) = claim.source {
                            row["source"] = source.into();
                        }
                        row
                    }
                }
            })
            .collect(),
    )
}

pub(super) fn skip_id(id: &str, owner: &str) -> String {
    hash::json(&("regpick.skip.v1", id, owner))
}

impl Decision<'_, '_> {
    /// These tags use insertion-ordered ECMAScript JSON, unlike the
    /// recursively sorted draft and operation envelopes.
    pub fn id(&self, hash: &str) -> String {
        let path = self.path;
        let mut identity = match self.key {
            Field::Json(pointer) => json!({"kind":"json-property","path":path,"pointer":pointer}),
            Field::Css(selector, name) => {
                json!({"kind":"css-variable","path":path,"selector":selector,"name":name})
            }
        };
        identity["previous"] = claims(&self.member.previous);
        identity["next"] = claims(&self.member.proposed);
        identity["affected"] = self.member.affected.into();
        hash::json(&("regpick.member.v1", hash, identity))
    }

    pub fn structured(&self) -> bool {
        matches!(
            self.local.value,
            Some(Scalar::Json(Value::Array(_) | Value::Object(_)))
        )
    }

    pub fn question(&self, scope: Scope<'_>, id: String) -> Question {
        let owners = self
            .member
            .owners()
            .into_iter()
            .filter(|key| scope.affected(key))
            .map(|owner| Owner {
                id: skip_id(&id, owner),
                owner: owner.to_owned(),
            })
            .collect();
        let (allow_local, allow_registry) = regpick_policy::member_permissions(
            self.member.disagreement,
            self.structured(),
            self.local.missing_parent,
        );
        Question {
            id,
            conflict: self.conflict(),
            allow_local,
            allow_registry,
            owners,
        }
    }

    pub fn resolve(&self, choice: Resolution) -> regpick_policy::MemberDecision {
        regpick_policy::resolve_member(
            choice == Resolution::Registry,
            self.local.raw.is_some(),
            self.structured(),
            self.local.missing_parent,
        )
    }
}
