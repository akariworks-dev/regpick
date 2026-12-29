//! Validate metadata and callable names at the same boundary for inline
//! config, loadable modules and the public plugin fixture helpers.
use super::{Definition, Kind, error};
use crate::error::{Error, Result};
use crate::packages::reserved_manager;
use crate::registry::Resource;
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Descriptor {
    slot: usize,
    metadata: Value,
    methods: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    #[serde(rename = "type")]
    kind: Kind,
    name: String,
    api_version: u8,
    version: String,
    scheme: Option<String>,
}

fn valid_scheme(s: &str) -> bool {
    s.len() > 1
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"+.-".contains(&c))
        && !matches!(s, "http" | "https" | "shadcn" | "file" | "components")
}

fn hint(value: &Value) -> &'static str {
    match value["type"].as_str() {
        Some("transform") => {
            "The transform hook was removed. Use defineTransform with { content, path, component }."
        }
        Some("registry-adapter") => {
            "External registry-adapter hooks were removed. Use defineSource with inline file content."
        }
        Some("path-resolver") => {
            "The path-resolver hook was removed. Use file.target or resolve.targets."
        }
        Some("package-manager") if value["name"].as_str().is_some_and(reserved_manager) => {
            "Choose a custom package manager name. auto, npm, pnpm, yarn and bun are reserved."
        }
        Some("package-manager") => {
            "Package managers require apiVersion 1, name, version, detect and buildInstallCommands. Remove lockfiles and check them in detect."
        }
        _ => {
            "Export the plugin directly with export default or module.exports. Check its type, version and methods."
        }
    }
}

impl TryFrom<Descriptor> for Definition {
    type Error = &'static str;
    fn try_from(raw: Descriptor) -> std::result::Result<Self, Self::Error> {
        let problem = hint(&raw.metadata);
        if raw.metadata.get("scheme").is_some_and(Value::is_null) {
            return Err(problem);
        }
        let Metadata {
            kind,
            name,
            api_version,
            version,
            scheme,
        } = serde_json::from_value(raw.metadata).map_err(|_| problem)?;
        let valid = |text: &str| {
            !text.is_empty()
                && text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') == text
        };
        if !valid(&name) || !valid(&version) || (kind != Kind::Source && scheme.is_some()) {
            return Err(problem);
        }
        let (api, methods): (u8, &[&str]) = match kind {
            Kind::Source if scheme.as_deref().is_some_and(valid_scheme) => (1, &["load"]),
            Kind::FileTransform => (1, &["transform"]),
            Kind::Resource if Resource::valid_kind(&name) => (2, &["resolve"]),
            Kind::PackageManager if !reserved_manager(&name) => {
                (1, &["detect", "buildInstallCommands"])
            }
            _ => return Err(problem),
        };
        if api != api_version
            || methods.len() != raw.methods.len()
            || !methods
                .iter()
                .all(|name| raw.methods.iter().any(|m| m == name))
        {
            return Err(problem);
        }
        Ok(Self {
            slot: raw.slot,
            kind,
            name,
            api_version,
            version,
            scheme,
        })
    }
}

pub(super) fn validate_inline(file: &Path, layer: &Value) -> Result<()> {
    for (i, entry) in layer["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if !entry.is_string() && serde_json::from_value::<Definition>(entry.clone()).is_err() {
            return Err(Error::new(
                "ConfigError",
                format!(
                    "Invalid config in {}, plugins[{i}]. {}",
                    file.display(),
                    hint(&entry["metadata"])
                ),
            ));
        }
    }
    Ok(())
}

pub(super) fn from_module(value: Value, specifier: &str) -> Result<Definition> {
    let reason = hint(&value["metadata"]);
    serde_json::from_value(value).map_err(|_| {
        error(format!(
            "Invalid plugin provided from module: {specifier}. {reason}"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn always_validate_untrusted_host_descriptors() {
        let source = || json!({"slot": 0,"metadata":{"type":"source","apiVersion":1,"name":"fixture","scheme":"test","version":"1"},"methods":["load"]});
        assert!(from_module(source(), "source").is_ok());
        for scheme in [
            "http",
            "file",
            "components",
            "https",
            "shadcn",
            "a",
            "A1",
            "test_1",
            "::",
            "",
        ] {
            let mut input = source();
            input["metadata"]["scheme"] = scheme.into();
            assert!(from_module(input, "source").is_err());
        }
        for methods in [
            json!([]),
            json!(["load", "run"]),
            json!(["transform"]),
            json!(["load", "load"]),
        ] {
            let mut input = source();
            input["methods"] = methods;
            assert!(from_module(input, "source").is_err());
        }
        let mut input = source();
        input["metadata"]["apiVersion"] = 2.into();
        assert!(from_module(input, "source").is_err());
        let manager = |name: &str| json!({"slot":1,"metadata":{"type":"package-manager","name":name,"apiVersion":1,"version":"2"},"methods":["buildInstallCommands","detect"]});
        for name in ["auto", "npm", "pnpm", "yarn", "bun", " first", ""] {
            assert!(from_module(manager(name), "module").is_err());
        }
        assert!(from_module(manager("internal"), "module").is_ok());
    }
}
