use crate::documents::model::{Owned, Property, Variable};
use crate::error::{Error, Result};
use crate::hash::{self, digest};
use crate::json::unique;
use crate::paths::{LOCKFILE, read_regular, source_id};
use indexmap::IndexMap;
use regpick_policy::Digest;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::Path;

pub const VERSION: u8 = 5;

// Omitted evidence is unknown. A null value should not silently turn into
// missing evidence, in particular on a read-modify-write round trip.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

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
