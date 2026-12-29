//! The SDK command tag is a string and options are a named object.
//! Keep Serde's remote helper private. Deriving it on the public enum
//! would generate an inherent deserialize method which bypasses those
//! checks and takes precedence over the trait method.
use super::{Query, Typecheck, UpdatePreview, present, typecheck};
use serde::Deserialize;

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
    Update(UpdatePreview),
    Candidate(UpdatePreview),
    Remove {
        #[serde(default, deserialize_with = "present")]
        registry: Option<String>,
        components: Vec<String>,
    },
}

impl<'de> Deserialize<'de> for Query {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        use serde::de::Error as _;
        // An adjacently tagged enum also accepts object tags. Preserve
        // duplicate-key rejection when checking the two fields up front.
        let crate::json::Unique(input) = crate::json::Unique::deserialize(d)?;
        if !input["command"].is_string() || !input["options"].is_object() {
            return Err(D::Error::custom("Expected a query command and options."));
        }
        QueryRecord::deserialize(input).map_err(D::Error::custom)
    }
}
