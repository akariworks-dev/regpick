//! The same declaration checks protect a registry and a plugin fixture.
//! Never accept the ownership or management fields used in the lockfile.
use super::index::{Claim, Groups, Review};
use super::model::{Declaration, Field, Property, Scalar, Variable, document_path, overlaps};
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum ResourceClaim {
    JsonProperty(Property),
    CssVariable(Variable),
}

impl ResourceClaim {
    fn parse(value: Value) -> Result<Self> {
        let invalid = || Error::validation("Invalid resource claim.");
        let object = value.as_object().ok_or_else(invalid)?;
        let keys: &[&str] = match value["kind"].as_str() {
            Some("json-property") => &["kind", "path", "pointer", "value"],
            Some("css-variable") => &["kind", "path", "selector", "name", "value"],
            _ => return Err(invalid()),
        };
        if object.keys().any(|key| !keys.contains(&key.as_str())) {
            return Err(Error::validation(
                "Unexpected excess property in resource claim.",
            ));
        }
        if keys.iter().any(|key| !object.contains_key(*key)) {
            return Err(Error::validation("Missing key in resource claim."));
        }
        let claim = serde_json::from_value(value).map_err(|_| invalid())?;
        let (valid_path, valid) = match &claim {
            Self::JsonProperty(p) => (document_path(&p.path, ".json"), p.valid()),
            Self::CssVariable(v) => (document_path(&v.path, ".css"), v.valid()),
        };
        if !valid_path {
            return Err(Error::validation("Invalid resource \"path\"."));
        }
        if !valid {
            return Err(Error::validation(
                "Invalid resource \"value\" or member key.",
            ));
        }
        Ok(claim)
    }
}

impl Declaration for ResourceClaim {
    fn key(&self) -> (&str, Field<'_>) {
        match self {
            Self::JsonProperty(p) => p.key(),
            Self::CssVariable(c) => c.key(),
        }
    }
    fn value(&self) -> Scalar<'_> {
        match self {
            Self::JsonProperty(p) => p.value(),
            Self::CssVariable(c) => c.value(),
        }
    }
}

pub(crate) fn decode(value: Value) -> Result<Vec<ResourceClaim>> {
    let Value::Array(values) = value else {
        return Err(Error::validation("Expected resource claims."));
    };
    if values.is_empty() {
        return Err(Error::validation(
            "Missing key at index 0. Expected at least one resource claim.",
        ));
    }
    values.into_iter().map(ResourceClaim::parse).collect()
}

/// Report every independent fixture conflict. The production writer stops
/// on the first failure from these same member and pointer checks.
pub(crate) fn inspect<'a>(
    cases: impl IntoIterator<Item = (&'a str, &'a [ResourceClaim])>,
) -> Vec<String> {
    let mut css = Groups::new();
    let mut json = Groups::new();
    for (record, (owner, claims)) in cases.into_iter().enumerate() {
        for (slot, claim) in claims.iter().enumerate() {
            let (path, key) = claim.key();
            let groups = match key {
                Field::Json(_) => &mut json,
                Field::Css(..) => &mut css,
            };
            let member = groups.entry(path).or_default().entry(key).or_default();
            member.proposed.push(Claim {
                owner,
                source: None,
                value: claim.value(),
                managed: false,
                record,
                slot,
            });
        }
    }
    let mut errors = vec![];
    for (path, mut fields) in json.into_iter().chain(css) {
        for (&key, member) in &mut fields {
            if let Err(e) = member.check(path, key, Review::Strict) {
                errors.push(e.message);
            }
        }
        let pointers = fields.keys().filter_map(|field| match field {
            Field::Json(p) => Some(*p),
            Field::Css(..) => None,
        });
        for pointer in overlaps(pointers) {
            errors.push(format!("Overlapping jsonProperties at {path} {pointer}."));
        }
    }
    errors
}
