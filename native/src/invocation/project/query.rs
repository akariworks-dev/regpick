//! The SDK command tag is a string and options are a named object.
//! Keep Serde's remote helper private. Deriving it on the public enum
//! would generate an inherent deserialize method which bypasses those
//! checks and takes precedence over the trait method.
use super::{Query, Typecheck, UpdatePreview, UpdateSource};
use crate::json::{named, present};
use serde::{Deserialize, Deserializer, de::Error as _};

fn typecheck<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Typecheck>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Setting {
        Enabled(bool),
        Project(String),
    }
    Ok(match Setting::deserialize(d)? {
        Setting::Enabled(false) => None,
        Setting::Enabled(true) => Some(Typecheck::Default),
        Setting::Project(file) => Some(Typecheck::Project(file)),
    })
}

// Keep the v1 fields flat on the wire. The engine receives a single,
// unambiguous source even when an embedder decodes a preview directly.
impl<'de> Deserialize<'de> for UpdatePreview {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Default, Deserialize)]
        #[serde(default, deny_unknown_fields)]
        struct Options {
            #[serde(deserialize_with = "present")]
            registry: Option<String>,
            #[serde(deserialize_with = "present")]
            candidate: Option<String>,
            #[serde(deserialize_with = "present")]
            components: Option<Vec<String>>,
            exclude: Vec<String>,
            merge: bool,
            portable: bool,
            overwrite: bool,
            diff: bool,
            explain: bool,
            #[serde(deserialize_with = "typecheck")]
            typecheck: Option<Typecheck>,
        }

        let options: Options = named(d)?;
        let source = match (options.registry, options.candidate) {
            (None, None) => UpdateSource::All,
            (Some(registry), None) => UpdateSource::Registry(registry),
            (Some(registry), Some(path)) => UpdateSource::Candidate { registry, path },
            (None, Some(_)) => return Err(D::Error::custom("A candidate requires a registry.")),
        };
        Ok(Self {
            source,
            components: options.components,
            exclude: options.exclude,
            merge: options.merge,
            portable: options.portable,
            overwrite: options.overwrite,
            diff: options.diff,
            explain: options.explain,
            typecheck: options.typecheck,
        })
    }
}

#[derive(Deserialize)]
#[serde(
    remote = "Query",
    tag = "command",
    content = "options",
    rename_all = "lowercase",
    deny_unknown_fields
)]
enum QueryRecord {
    Status {},
    Doctor {
        #[serde(default)]
        bases: bool,
    },
    List {
        #[serde(default, deserialize_with = "present")]
        source: Option<String>,
    },
    Validate {
        source: String,
        #[serde(default, deserialize_with = "present")]
        registry: Option<String>,
        #[serde(default, deserialize_with = "present")]
        format: Option<String>,
        #[serde(default, deserialize_with = "present")]
        components: Option<Vec<String>>,
    },
    Add {
        registry: String,
        components: Vec<String>,
        #[serde(default)]
        portable: bool,
        #[serde(default)]
        overwrite: bool,
        #[serde(default)]
        diff: bool,
        #[serde(default, deserialize_with = "typecheck")]
        typecheck: Option<Typecheck>,
    },
    Track {
        registry: String,
        components: Vec<String>,
        #[serde(default, deserialize_with = "present")]
        from: Option<String>,
        #[serde(default)]
        portable: bool,
        #[serde(default)]
        diff: bool,
        #[serde(default)]
        bases: bool,
    },
    #[serde(alias = "candidate")]
    Update(UpdatePreview),
    Remove {
        #[serde(default, deserialize_with = "present")]
        registry: Option<String>,
        components: Vec<String>,
    },
}

impl<'de> Deserialize<'de> for Query {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // An adjacently tagged enum also accepts object tags. Preserve
        // duplicate-key rejection when checking the two fields up front.
        let crate::json::Unique(input) = crate::json::Unique::deserialize(d)?;
        if !input["command"].is_string() || !input["options"].is_object() {
            return Err(D::Error::custom("Expected a query command and options."));
        }
        // The dedicated SDK method promises candidate evidence. A missing
        // path must never silently select the installed registry.
        if input["command"] == "candidate" && !input["options"]["candidate"].is_string() {
            return Err(D::Error::custom("Expected a candidate path."));
        }
        QueryRecord::deserialize(input).map_err(D::Error::custom)
    }
}
