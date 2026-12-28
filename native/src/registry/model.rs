//! Only the reader assigns the origin. A remote document cannot opt into
//! local file reads by supplying its own metadata.
use super::error;
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

#[derive(Debug, Clone, Default)]
pub struct Origin {
    pub adapter: &'static str,
    pub source: Arc<str>,
}

fn kind() -> String {
    "registry:file".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct File {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default = "kind", rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Arc<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl File {
    pub fn label(&self, index: usize) -> String {
        [&self.url, &self.path, &self.target]
            .into_iter()
            .flatten()
            .find(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| format!("files[{index}]"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Property {
    pub path: String,
    pub pointer: String,
    pub value: Value,
}

pub fn document_path(path: &str, extension: &str) -> bool {
    let Some(stem) = path.strip_suffix(extension) else {
        return false;
    };
    let mut parts = stem.rsplit('/');
    let file = parts.next().unwrap_or_default();
    if extension == ".json"
        && (matches!(
            file,
            "package" | "package-lock" | "npm-shrinkwrap" | "components"
        ) || ["regpick", "tsconfig", "jsconfig"]
            .iter()
            .any(|prefix| file.starts_with(prefix)))
    {
        return false;
    }
    let valid = |s: &str| {
        s.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && s.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
    };
    valid(file) && parts.all(|part| part != "node_modules" && valid(part))
}

impl Property {
    pub fn valid(&self) -> bool {
        document_path(&self.path, ".json")
            && !self.value.is_object()
            && !self.value.is_array()
            && self.pointer.strip_prefix('/').is_some_and(|path| {
                path.split('/').all(|segment| {
                    !matches!(segment, "__proto__" | "constructor" | "prototype")
                        && segment.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
                        && segment
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                })
            })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub name: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(rename = "type", default = "kind")]
    pub kind: String,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub dev_dependencies: Vec<String>,
    #[serde(default)]
    pub registry_dependencies: Vec<String>,
    #[serde(default)]
    pub files: Vec<File>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub json_properties: Vec<Property>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resources: Vec<Resource>,
    #[serde(skip)]
    pub origin: Origin,
    #[serde(skip)]
    pub unsupported: Vec<String>,
    #[serde(skip)]
    pub missing_name: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resource {
    pub kind: String,
    pub value: Value,
}

impl Resource {
    fn valid(&self) -> bool {
        let part = |s: &str| {
            s.starts_with(|c: char| c.is_ascii_lowercase())
                && s.bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        };
        self.kind
            .split_once(':')
            .is_some_and(|(a, b)| !matches!(a, "regpick" | "shadcn") && part(a) && part(b))
            && !self.value.is_array()
            && !self.value.is_object()
    }
}

fn unsupported(raw: &Value) -> Vec<String> {
    ["css", "cssVars", "tailwind", "envVars", "font", "extends"]
        .into_iter()
        .filter(|&key| match &raw[key] {
            Value::Null => false,
            Value::Object(o) => !o.is_empty(),
            Value::Array(a) => !a.is_empty(),
            _ => true,
        })
        .map(String::from)
        .collect()
}

impl Item {
    pub fn parse(mut raw: Value, origin: Origin) -> Result<Self> {
        let mut operations = unsupported(&raw);
        let invalid = || error("Manifest validation failed: Invalid component.");
        let object = raw.as_object_mut().ok_or_else(invalid)?;
        let name = object.get("name");
        if name.is_some_and(|n| !n.is_string() || n == "")
            || object.get("version").is_some_and(Value::is_null)
        {
            return Err(invalid());
        }
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let missing = name.is_none() && title.is_none();
        let fallback = title.unwrap_or("unnamed-item").to_owned();
        let name = object
            .entry("name")
            .or_insert_with(|| Value::String(fallback))
            .clone();
        object.entry("title").or_insert(name);
        if let Some(files) = object.get("files").and_then(Value::as_array)
            && files.iter().any(|f| {
                !f.is_object()
                    || ["path", "target", "url", "content"]
                        .iter()
                        .any(|k| f.get(k).is_some_and(Value::is_null))
            })
        {
            return Err(invalid());
        }
        let mut item: Self = serde_json::from_value(raw)
            .map_err(|e| error(format!("Manifest validation failed: {e}")))?;
        if !item.json_properties.iter().all(Property::valid)
            || !item.resources.iter().all(Resource::valid)
        {
            return Err(invalid());
        }
        if matches!(
            item.kind.as_str(),
            "registry:style"
                | "registry:theme"
                | "registry:font"
                | "registry:base"
                | "registry:icon-library"
        ) {
            operations.push(item.kind.clone());
        }
        for file in &mut item.files {
            if file.kind == "registry:file" && file.target.as_deref().is_none_or(str::is_empty) {
                file.kind.clone_from(&item.kind);
            }
        }
        item.origin = origin;
        item.unsupported = operations;
        item.missing_name = missing;
        Ok(item)
    }

    pub fn valid_name(&self) -> bool {
        !self.missing_name && !self.name.trim().is_empty()
    }

    pub fn check_supported(&self) -> Result<()> {
        if self.unsupported.is_empty() {
            return Ok(());
        }
        Err(Error::validation(format!(
            "Unsupported registry operations for {}: {}. Regpick cannot apply the complete item. No files written.",
            self.name,
            self.unsupported.join(", ")
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn restrict_document_paths_and_properties() {
        for path in [
            "package.json",
            "src/tsconfig-dev.json",
            "src/node_modules/de.json",
            "../en.json",
            "a/.json",
            "regpick.json",
            "a//b.json",
        ] {
            assert!(!document_path(path, ".json"), "{path}");
        }
        let mut property = Property {
            path: "src/locales/en-us.json".into(),
            pointer: "/labels/primary".into(),
            value: json!(true),
        };
        assert!(property.valid());
        for pointer in ["/labels/", "/constructor/a", "__proto__", "/../a", "/0"] {
            property.pointer = pointer.into();
            assert!(!property.valid());
        }
    }
}
