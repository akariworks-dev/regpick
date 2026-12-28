//! Validate against the same two vendored schemas as the npm SDK. The
//! registry only contains these built-ins and remote retrieval is disabled.
use crate::error::{Error, Result};
use crate::invocation::Invocation;
use crate::paths;
use jsonschema::error::{TypeKind, ValidationErrorKind};
use jsonschema::{Draft, Registry, ValidationError, Validator};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::LazyLock;

const ITEM: &str = include_str!("../../../../src/integrations/shadcn/schema/registry-item.json");
const INDEX: &str = include_str!("../../../../src/integrations/shadcn/schema/registry.json");
const ITEM_ID: &str = "https://ui.shadcn.com/schema/registry-item.json";

fn schema(text: &str) -> Value {
    let mut schema: Value = serde_json::from_str(text).expect("vendored JSON Schema");
    schema["$schema"] = "http://json-schema.org/draft-07/schema#".into();
    schema
}

static ITEM_SCHEMA: LazyLock<Validator> = LazyLock::new(|| {
    jsonschema::options()
        .with_draft(Draft::Draft7)
        .build(&schema(ITEM))
        .expect("vendored item schema")
});
static INDEX_SCHEMA: LazyLock<Validator> = LazyLock::new(|| {
    let registry = Registry::new()
        .add(ITEM_ID, schema(ITEM))
        .expect("item URI")
        .prepare()
        .expect("offline schema registry");
    jsonschema::options()
        .with_draft(Draft::Draft7)
        .with_registry(&registry)
        .build(&schema(INDEX))
        .expect("vendored index schema")
});

#[derive(Serialize, Debug)]
pub(super) struct Issue {
    code: &'static str,
    pub path: String,
    pub message: String,
}

// Do not include an invalid value, environment key or nested selector in a
// diagnostic. Only structural field names from the schemas are reportable.
fn pointer(path: &str) -> String {
    if path.is_empty() {
        return "/".into();
    }
    let mut end = 0;
    for segment in path.split('/').skip(1) {
        end += segment.len() + 1;
        if matches!(segment, "envVars" | "css" | "cssVars" | "meta" | "tailwind") {
            break;
        }
    }
    path[..end].to_owned()
}

fn collect(error: &ValidationError<'_>, issues: &mut Vec<Issue>) {
    use ValidationErrorKind as Kind;
    let message = match error.kind() {
        Kind::Type {
            kind: TypeKind::Single(expected),
        } => format!("must be {expected}"),
        Kind::Enum { .. } => "must be equal to one of the allowed values".into(),
        Kind::Required { property } => format!(
            "must have required property '{}'",
            property.as_str().unwrap_or_default()
        ),
        Kind::FalseSchema => "boolean schema is false".into(),
        Kind::OneOfNotValid { context } | Kind::AnyOf { context } => {
            for reason in context.iter().flatten() {
                collect(reason, issues);
            }
            if matches!(error.kind(), Kind::AnyOf { .. }) {
                "must match a schema in anyOf".into()
            } else {
                "must match exactly one schema in oneOf".into()
            }
        }
        _ => "invalid value".into(),
    };
    issues.push(Issue {
        code: "schema_violation",
        path: pointer(error.instance_path().as_str()),
        message,
    });
}

pub(super) fn catalog(value: &Value) -> bool {
    value.get("items").is_some() || value.get("include").is_some()
}

// The SDK exposes diagnostics in schema order. The Rust validator traverses
// instance keys in insertion order. Compute an order only for failing paths,
// keeping array indices and free-form keys in their original order.
fn rank(error: &ValidationError<'_>, index: bool) -> Vec<usize> {
    static ITEM_FIELDS: LazyLock<Value> = LazyLock::new(|| schema(ITEM));
    static INDEX_FIELDS: LazyLock<Value> = LazyLock::new(|| schema(INDEX));
    let mut node = if index { &*INDEX_FIELDS } else { &*ITEM_FIELDS };
    let mut path = error.evaluation_path().as_str().split('/').skip(1);
    let mut instance = error.instance_path().as_str().split('/').skip(1);
    let mut key = Vec::new();
    while let Some(step) = path.next() {
        match step {
            "$ref" => node = &ITEM_FIELDS,
            "properties" => {
                let Some(field) = path.next() else {
                    break;
                };
                instance.next();
                let fields = &node["properties"];
                let order = fields
                    .as_object()
                    .and_then(|map| map.keys().position(|k| k == field))
                    .unwrap_or_default();
                key.extend([3, order]);
                node = &fields[field];
            }
            "items" => {
                key.push(
                    instance
                        .next()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or_default(),
                );
                node = &node["items"];
            }
            "allOf" => {
                let pos = path
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or_default();
                key.extend([0, pos]);
                node = &node["allOf"][pos];
            }
            "then" | "else" => {
                key.push(0);
                node = &node[step];
            }
            "required" => key.push(2),
            _ => break,
        }
    }
    key
}

pub(super) fn check(value: &Value) -> Vec<Issue> {
    let validator = if catalog(value) {
        &*INDEX_SCHEMA
    } else {
        &*ITEM_SCHEMA
    };
    let mut issues = Vec::new();
    let mut errors: Vec<_> = validator.iter_errors(value).collect();
    if errors.len() > 1 {
        errors.sort_by_cached_key(|e| rank(e, catalog(value)));
    }
    for error in errors {
        collect(&error, &mut issues);
    }
    issues
}

pub(super) fn local(source: &str) -> bool {
    paths::local_source(source)
        && !source.starts_with("file://")
        && !matches!(source.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
}

pub fn validate(args: &Invocation, source: &str) -> Result<Value> {
    if args.registry.is_some() || !args.select.is_empty() {
        return Err(Error::validation(
            "Use a build directory for --registry or --select.",
        ));
    }
    if !local(source) {
        return Err(Error::validation(
            "Expected a local JSON file for --format shadcn.",
        ));
    }
    let path = paths::resolve(&args.root, source)?;
    let invalid = || Error::validation("Expected a regular local JSON file for --format shadcn.");
    if path.special || path.blocked_by.is_some() {
        return Err(invalid());
    }
    let bytes = path.read()?.ok_or_else(invalid)?;
    let value: Value =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(|_| Error::validation("Expected a valid UTF-8 JSON document."))?;
    let index = catalog(&value);
    let entries = if index {
        value["items"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
    } else if value.is_object() {
        std::slice::from_ref(&value)
    } else {
        &[]
    };
    let count: usize = entries
        .iter()
        .map(|e| e["files"].as_array().map_or(0, Vec::len))
        .sum();
    let issues = check(&value);
    Ok(
        json!({"schemaVersion":1,"command":"validate","format":"shadcn","schema":if index{"registry"}else{"registry-item"},"source":source,"componentCount":entries.len(),"fileCount":count,"status":if issues.is_empty(){"ok"}else{"issues_found"},"issues":issues}),
    )
}
