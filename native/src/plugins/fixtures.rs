//! Validation for the public plugin test helpers. These operations have
//! no filesystem, network or execution privileges. The JS caller holds
//! the callback and supplies its result as data.
use super::{Definition, Kind, registry::inline_items};
use crate::documents::claims;
use crate::error::{Error, Result};
use crate::hash;
use crate::registry::{Item, Origin};
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn prepare(kind: &str, plugin: Value, input: &Value) -> Result<()> {
    let invalid = || Error::validation(format!("Invalid {kind} plugin definition."));
    let descriptor: Definition = serde_json::from_value(plugin).map_err(|_| invalid())?;
    let nonempty = |key: &str| input[key].as_str().is_some_and(|s| !s.is_empty());
    match (kind, descriptor.kind) {
        ("resource", Kind::Resource) => {
            let valid = nonempty("component")
                && input
                    .get("value")
                    .is_some_and(|x| !x.is_object() && !x.is_array());
            if !valid {
                return Err(Error::validation("Invalid resource input."));
            }
        }
        ("file-transform", Kind::FileTransform) => {
            if !nonempty("component") || !nonempty("path") || !input["content"].is_string() {
                return Err(Error::validation("Invalid transform input."));
            }
        }
        ("source", Kind::Source) => {
            let fixture = || Error::validation("Invalid source fixture.");
            let locator = input["locator"].as_str().ok_or_else(fixture)?;
            if let Some(responses) = input.get("responses")
                && !responses
                    .as_object()
                    .is_some_and(|r| r.values().all(Value::is_string))
            {
                return Err(fixture());
            }
            if locator.split_once("://").map(|(scheme, _)| scheme) != descriptor.scheme.as_deref() {
                return Err(Error::validation("Unexpected source scheme."));
            }
        }
        _ => return Err(invalid()),
    }
    Ok(())
}

pub fn source(name: &str, locator: &str, text: &str) -> Result<Value> {
    let raw = inline_items(name, text)?;
    let origin = Origin {
        adapter: format!("source:{name}").into(),
        source: locator.into(),
        provider: None,
    };
    let mut names = HashSet::with_capacity(raw.len());
    let mut items = Vec::with_capacity(raw.len());
    for input in raw {
        let item = Item::parse(input, origin.clone())
            .map_err(|_| Error::validation("Manifest validation failed."))?;
        if !item.valid_name() || !item.unsupported.is_empty() {
            return Err(Error::validation("Invalid or unsupported source item."));
        }
        if !names.insert(item.name.clone()) {
            return Err(Error::validation("Duplicate source item."));
        }
        items.push(item);
    }
    // Include normalized contents in the repeatability check without
    // sending source files back across the process boundary.
    Ok(
        json!({"names":items.iter().map(|item|&item.name).collect::<Vec<_>>(),"id":hash::json(&items)}),
    )
}

pub fn resource(component: &str, raw: Value) -> Result<Value> {
    let claims = claims::decode(raw)?;
    if let Some(issue) = claims::inspect([(component, claims.as_slice())])
        .into_iter()
        .next()
    {
        return Err(Error::validation(issue));
    }
    Ok(json!(claims))
}

pub fn resources(cases: Vec<(String, Value)>) -> Result<Vec<String>> {
    let cases = cases
        .into_iter()
        .map(|(component, values)| Ok((component, claims::decode(values)?)))
        .collect::<Result<Vec<_>>>()?;
    Ok(claims::inspect(
        cases
            .iter()
            .map(|(name, values)| (name.as_str(), values.as_slice())),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_source_data_and_identifiers_are_both_checked() {
        let run = |text| source("catalog", "test://fixtures", text);
        for text in [
            r#"[{"name":"a","url":"remote"}]"#,
            r#"[{"name":"a","files":[{"url":"remote","content":"x"}]}]"#,
            r#"[{"name":"a","files":[]},{"name":"a","files":[]}]"#,
            r#"[{"name":"a","files":[],"css":{"danger":"yes"}}]"#,
        ] {
            assert!(run(text).is_err());
        }
        let first =
            run(r#"[{"name":"a","files":[{"path":"card.ts","content":"first"}]}]"#).unwrap();
        let second =
            run(r#"[{"name":"a","files":[{"path":"card.ts","content":"second"}]}]"#).unwrap();
        assert_eq!(first["names"], second["names"]);
        assert_ne!(first["id"], second["id"]);
        assert!(!first.to_string().contains("first"));
    }

    #[test]
    fn a_plugin_cannot_assign_ownership_or_alias_an_ancestor() {
        let property = |pointer: &str| json!({"kind":"json-property","path":"tokens.json","pointer":pointer,"value":null});
        let mut managed = property("/radius");
        managed["managed"] = true.into();
        assert!(resource("card", json!([managed])).is_err());
        assert!(resource("card", json!([property("/__proto__")])).is_err());
        let issues = resources(vec![
            ("card".into(), json!([property("/radius")])),
            ("button".into(), json!([property("/radius/unit")])),
        ])
        .unwrap();
        assert_eq!(issues.len(), 1);
        assert!(issues[0].contains("Overlapping"));
    }
}
