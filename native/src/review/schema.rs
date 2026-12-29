//! Review reads v1 CLI results from independent projects. Check the
//! versioned wire shape, then evaluate invariants against the original
//! values. Extra fields must neither leak into summaries nor hide evidence
//! from another variant (for example a revision on a retained dependency).
use jsonschema::Validator;
use serde_json::{Value, json};
use std::sync::LazyLock;

pub(super) fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

pub(super) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn allow_extensions(schema: &mut Value) {
    match schema {
        Value::Array(values) => values.iter_mut().for_each(allow_extensions),
        Value::Object(object) => {
            if object.get("additionalProperties") == Some(&Value::Bool(false)) {
                object.swap_remove("additionalProperties");
            }
            object.values_mut().for_each(allow_extensions);
        }
        _ => {}
    }
}

static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    let mut schema: Value =
        serde_json::from_str(include_str!("../../../regpick.result.schema.json"))
            .expect("bundled v1 result schema");
    allow_extensions(&mut schema);
    schema
});

fn validator(mut root: Value) -> Validator {
    root["$defs"] = SCHEMA["$defs"].clone();
    jsonschema::validator_for(&root).expect("bundled result validator")
}

fn command(name: &str) -> Validator {
    let variant = items(&SCHEMA["anyOf"])
        .iter()
        .find(|schema| {
            items(&schema["properties"]["command"]["enum"])
                .iter()
                .any(|n| n == name)
        })
        .expect("known command");
    validator(variant.clone())
}

static UPDATE: LazyLock<Validator> = LazyLock::new(|| command("update"));
static INSPECTION: LazyLock<Validator> = LazyLock::new(|| command("doctor"));
static DEPENDENCIES: LazyLock<Validator> = LazyLock::new(|| {
    validator(json!({
        "type":"array","minItems":1,"items":{"$ref":"#/$defs/DependencyIssue"}
    }))
});

pub(super) fn update(value: &Value) -> bool {
    value["command"] == "update" && UPDATE.is_valid(value)
}

pub(super) fn doctor(value: &Value) -> bool {
    value["command"] == "doctor" && INSPECTION.is_valid(value)
}

pub(super) fn dependency_conflict(value: &Value) -> bool {
    value.is_array() && DEPENDENCIES.is_valid(value)
}
