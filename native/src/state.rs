use crate::documents::model::{Owned, Property, Variable};
use crate::error::{Error, Result};
use crate::hash::{self, digest};
use crate::json::{present, unique};
use crate::paths::{LOCKFILE, read_regular, source_id};
use indexmap::IndexMap;
use regpick_policy::Digest;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::Path;

pub const VERSION: u8 = 5;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedFile {
    pub path: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub hash: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl TrackedFile {
    pub fn digest(&self) -> Option<Digest> {
        self.hash.as_deref().and_then(hash::parse)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub name: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub source: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub version: Option<String>,
    pub installed_at: String,
    pub files: Vec<TrackedFile>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub skipped_paths: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub dependencies: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub dev_dependencies: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub registry_dependencies: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub portable_bases: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub json_properties: Option<Vec<Owned<Property>>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub css_variables: Option<Vec<Owned<Variable>>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Record {
    pub fn has_members(&self) -> bool {
        !self.properties().is_empty() || !self.variables().is_empty()
    }

    pub fn properties(&self) -> &[Owned<Property>] {
        self.json_properties.as_deref().unwrap_or_default()
    }

    pub fn variables(&self) -> &[Owned<Variable>] {
        self.css_variables.as_deref().unwrap_or_default()
    }

    pub fn skipped(&self) -> &[String] {
        self.skipped_paths.as_deref().unwrap_or_default()
    }

    pub fn valid(&self) -> bool {
        !self.name.trim().is_empty()
            && self.source.as_ref().is_none_or(|s| !s.trim().is_empty())
            && self
                .registry_dependencies
                .iter()
                .flatten()
                .all(|s| !s.trim().is_empty())
            && self.skipped().iter().all(|s| !s.is_empty())
            && self.files.iter().all(|f| {
                !f.path.is_empty()
                    && (f.hash.is_none() || f.digest().is_some())
                    && f.extra.get("shadcnTransform").is_none_or(|v| {
                        v.is_object() && v.get("useClient").is_none_or(|c| c == "keep")
                    })
            })
            && self.extra.get("shadcnImports").is_none_or(|v| {
                v.as_object().is_some_and(|o| {
                    o.values()
                        .all(|alias| alias == "components" || alias == "ui")
                })
            })
            && self.properties().iter().all(|p| p.claim.valid())
            && self.variables().iter().all(|v| v.claim.valid())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub lockfile_version: u8,
    pub components: IndexMap<String, Record>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            lockfile_version: VERSION,
            components: IndexMap::new(),
            extra: Map::new(),
        }
    }
}

pub struct Snapshot {
    pub state: State,
    pub hash: Option<Digest>,
}

impl State {
    pub fn load(root: &Path) -> Result<Snapshot> {
        let path = root.join(LOCKFILE);
        let invalid =
            |reason: &str| Error::file(format!("Cannot read {}. {}", path.display(), reason));
        let guidance = "Check permissions and the lockfile format (v5). Preserve the file and use a compatible Regpick version before retrying.";
        let Some(bytes) = read_regular(&path).map_err(|_| invalid(guidance))? else {
            return Ok(Snapshot {
                state: State::default(),
                hash: None,
            });
        };
        let raw = unique(&bytes).map_err(|error| {
            if error.to_string().starts_with("Duplicate JSON") {
                invalid("Duplicate JSON property. Preserve the file and compare it with a verified checkpoint.")
            } else {
                invalid(guidance)
            }
        })?;
        if let Some(version) = raw["lockfileVersion"].as_i64()
            && version != i64::from(VERSION)
        {
            return Err(invalid(&format!(
                "Unsupported lockfile version {version}. Expected v5. Preserve the file and use a compatible Regpick version. Do not edit the version number."
            )));
        }
        let state: Self = serde_json::from_value(raw).map_err(|_| invalid(guidance))?;
        if !state.valid() {
            return Err(invalid(guidance));
        }
        state.index(root)?;
        Ok(Snapshot {
            state,
            hash: Some(digest(bytes)),
        })
    }

    pub fn valid(&self) -> bool {
        self.lockfile_version == VERSION && self.components.values().all(Record::valid)
    }

    /// Storage keys can be arbitrary. Component identity is (source, name).
    pub fn index<'a>(&'a self, root: &Path) -> Result<HashMap<(String, &'a str), &'a str>> {
        let mut owners = HashMap::new();
        for (key, record) in &self.components {
            if let Some(source) = &record.source {
                let identity = (source_id(root, source)?, record.name.as_str());
                if let Some(prior) = owners.insert(identity, key.as_str()) {
                    let quote = |k: &str| Value::String(k.to_string());
                    return Err(Error::validation(format!(
                        "Duplicate component identity in regpick.lock.json at keys {} and {}. Compare their ownership records with a verified checkpoint before retrying.",
                        quote(prior),
                        quote(key)
                    )));
                }
            }
        }
        Ok(owners)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn v5_preserves_extensions_missing_evidence_and_verified_empty_lists() {
        let project = tempfile::tempdir().unwrap();
        let data = json!({
            "lockfileVersion":5,
            "custom":{"schema":"foreign"},
            "components":{
                "alias":{
                    "installedAt":"today","source":"./registry","name":"button",
                    "files":[{"path":"a.ts","custom":{"v":1}}],
                    "dependencies":[],"custom":true,
                    "cssVariables":[{"path":"style.css","selector":":root","name":"--color",
                      "value":"red","managed":true,"custom":1}],
                    "jsonProperties":[{"path":"data.json","pointer":"/enabled","value":false,
                      "managed":false,"custom":"preserve"}]
                },
                "card":{"installedAt":"today","source":"./registry","name":"card",
                  "files":[{"path":"card.ts","hash":"a".repeat(64)}],"registryDependencies":[]}
            }
        });
        let bytes = format!("{data}\n");
        let root = project.path();
        fs::write(root.join(LOCKFILE), &bytes).unwrap();
        let Snapshot { state, hash } = State::load(root).unwrap();
        assert_eq!(hash, Some(digest(bytes)));
        assert_eq!(
            state.index(root).unwrap()[&(source_id(root, "./registry").unwrap(), "button")],
            "alias"
        );
        assert_eq!(state.components["alias"].registry_dependencies, None);
        assert_eq!(state.components["card"].registry_dependencies, Some(vec![]));
        assert_eq!(serde_json::to_value(state).unwrap(), data);
    }

    #[test]
    fn only_a_missing_lockfile_allows_an_empty_initial_state() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let path = root.join(LOCKFILE);
        let empty = State::load(root).unwrap();
        assert!(empty.hash.is_none() && empty.state.components.is_empty());
        let reject = |bytes: &[u8]| {
            fs::write(&path, bytes).unwrap();
            assert!(
                State::load(root).is_err(),
                "{}",
                String::from_utf8_lossy(bytes)
            );
            assert_eq!(fs::read(&path).unwrap(), bytes);
        };
        for raw in [
            b"".as_slice(),
            br#"{"lockfileVersion":5,"components":{},"components":{}}"#,
            br#"{"lockfileVersion":5,"components":{"card":{},"c\u0061rd":{}}}"#,
            br#"{"lockfileVersion":5,"components":{},"extra":[{"a":1,"a":2}]}"#,
            b"{\"lockfileVersion\":5,\"components\":{},\"note\":\"\xff\"}",
            br#"{"lockfileVersion":5,"components":{}"#,
            br#"{"lockfileVersion":6,"components":{}}"#,
        ] {
            reject(raw);
        }
        let mut invalid = vec![
            json!({"name":"   "}),
            json!({"source":"  "}),
            json!({"registryDependencies":["card",""]}),
            json!({"registryDependencies":null}),
            json!({"files":[{"path":""}]}),
        ];
        for hash in [
            Value::Null,
            json!(123),
            json!(""),
            json!("a".repeat(63)),
            json!("A".repeat(64)),
            json!("z".repeat(64)),
            json!("b".repeat(65)),
        ] {
            invalid.push(json!({"files":[{"path":"a.ts","hash":hash,"extra":true}]}));
        }
        for change in invalid {
            let mut item = json!({"name":"card","installedAt":"now","files":[]});
            item.as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            let data = json!({"lockfileVersion":5,"custom":true,"components":{"card":item}});
            reject(&serde_json::to_vec(&data).unwrap());
        }
    }
}
