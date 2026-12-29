//! Read configuration layers before resolving any plugin modules. Settings
//! display and edits work even if a configured plugin is not installed.
pub mod settings;

use crate::atomic;
use crate::error::{Error, ErrorCode, Result};
use crate::hash::digest;
use crate::inputs::Inputs;
use crate::invocation::Invocation;
use crate::json::unique;
use crate::paths::read_regular;
use crate::plugins::{Plugins, Reference};
use crate::transaction;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

type Strings = IndexMap<String, String>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Config {
    #[serde(rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub resolve: Resolve,
    pub registry: Registry,
    pub install: Install,
    pub plugins: Vec<Reference>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resolve {
    pub targets: Strings,
    pub aliases: Strings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Registry {
    pub sources: Strings,
    pub prefer_manifest_target: bool,
}

fn target_list<'de, D: serde::Deserializer<'de>>(
    d: D,
    extension: &str,
) -> std::result::Result<Option<Vec<String>>, D::Error> {
    let paths = Vec::<String>::deserialize(d)?;
    if let Some(path) = paths
        .iter()
        .find(|p| !crate::documents::model::document_path(p, extension))
    {
        return Err(serde::de::Error::custom(format!(
            "Invalid {extension} document target {path:?}."
        )));
    }
    Ok(Some(paths))
}

fn stylesheets<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Vec<String>>, D::Error> {
    target_list(d, ".css")
}
fn json_documents<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Vec<String>>, D::Error> {
    target_list(d, ".json")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Install {
    #[serde(
        default,
        deserialize_with = "stylesheets",
        skip_serializing_if = "Option::is_none"
    )]
    pub css_targets: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "json_documents",
        skip_serializing_if = "Option::is_none"
    )]
    pub json_targets: Option<Vec<String>>,
    pub package_manager: String,
    pub overwrite_policy: OverwritePolicy,
    pub allow_outside_project: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OverwritePolicy {
    Prompt,
    Overwrite,
    Skip,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            schema: None,
            resolve: Resolve {
                targets: [
                    ("registry:icon", "src/components/ui/icons"),
                    ("registry:component", "src/components/ui"),
                    ("registry:file", "src/components/ui"),
                ]
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .collect(),
                aliases: Strings::new(),
            },
            registry: Registry {
                sources: Strings::new(),
                prefer_manifest_target: true,
            },
            install: Install {
                css_targets: None,
                json_targets: None,
                package_manager: "auto".into(),
                overwrite_policy: OverwritePolicy::Prompt,
                allow_outside_project: false,
            },
            plugins: vec![],
        }
    }
}

fn error(message: impl Into<String>) -> Error {
    Error::new(ErrorCode::ConfigError, message)
}

fn local(dir: &Path) -> Result<Option<PathBuf>> {
    let mut found: Option<PathBuf> = None;
    for stem in ["regpick.config", "regpick", ".regpickrc", "regpickrc"] {
        for extension in [".json", ".js", ".ts", ".mjs", ".cjs", ""] {
            let name = format!("{stem}{extension}");
            let path = dir.join(&name);
            if !path.is_file() {
                continue;
            }
            if stem != "regpick.config" || extension.is_empty() {
                let ext = if extension.is_empty() {
                    ".json"
                } else {
                    extension
                };
                return Err(error(format!(
                    "Unsupported config {}. Move settings to regpick.config{ext} in the same directory. Merge with any existing config first.",
                    path.display()
                )));
            }
            if let Some(other) = found {
                let previous = other.file_name().unwrap_or_default().to_string_lossy();
                return Err(error(format!(
                    "Multiple local Regpick configs in {}. Combine {previous} and {name} into one file.",
                    dir.display()
                )));
            }
            found = Some(path);
        }
    }
    Ok(found)
}

pub fn discover(root: &Path) -> Result<Vec<PathBuf>> {
    let mut configs = vec![];
    let mut packages = vec![];
    for dir in root.ancestors().take_while(|d| d.parent().is_some()) {
        if let Some(file) = local(dir)? {
            configs.push(file);
        }
        let package = dir.join("package.json");
        if package.is_file() {
            packages.push(package);
        }
    }
    configs.extend(packages);
    Ok(configs)
}

fn safe_keys(value: &Value) -> bool {
    match value {
        Value::Object(o) => !o.contains_key("__proto__") && o.values().all(safe_keys),
        Value::Array(a) => a.iter().all(safe_keys),
        _ => !value.is_null(),
    }
}

fn defaults(value: &mut Value, fallback: Value) {
    match (value, fallback) {
        (Value::Object(to), Value::Object(from)) => {
            for (key, v) in from {
                if let Some(current) = to.get_mut(&key) {
                    defaults(current, v);
                } else {
                    to.insert(key, v);
                }
            }
        }
        (Value::Array(to), Value::Array(from)) => to.extend(from),
        _ => {}
    }
}

fn wrapper(file: &Path) -> (&'static str, &'static str) {
    match file.extension().and_then(|s| s.to_str()) {
        Some("json") => ("", ""),
        Some("cjs") => ("module.exports = ", ";"),
        _ => ("export default ", ";"),
    }
}

fn parse(file: &Path, bytes: &[u8]) -> Result<Option<Value>> {
    let invalid = || {
        error(format!(
            "Invalid config in {}. Use strict UTF-8 JSON with unique keys in Regpick settings.",
            file.display()
        ))
    };
    let (prefix, suffix) = wrapper(file);
    let text = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let body = text
        .trim_end()
        .strip_prefix(prefix)
        .and_then(|v| v.strip_suffix(suffix))
        .ok_or_else(|| {
            error(format!(
                "Cannot load executable configuration {}.",
                file.display()
            ))
        })?;
    let value = if file.ends_with("package.json") {
        let Some(settings) =
            crate::json::package_settings(body.as_bytes()).map_err(|_| invalid())?
        else {
            return Ok(None);
        };
        settings
    } else {
        unique(body.as_bytes()).map_err(|_| invalid())?
    };
    if !value.is_object()
        || !safe_keys(&value)
        || value["plugins"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|entry| !entry.as_str().is_some_and(|s| !s.is_empty()))
        })
    {
        return Err(invalid());
    }
    Ok(Some(value))
}

impl Config {
    pub fn historical(tree: &crate::history::Tree) -> Result<Option<Resolve>> {
        if tree.has("regpick.json") {
            return Err(error(
                "Unsupported historical regpick.json. Select a commit with regpick.config.json or use a compatible CLI.",
            ));
        }
        let path = Path::new("regpick.config.json");
        if !tree.has(path) {
            return Ok(None);
        }
        let invalid = || {
            error(
                "Cannot read historical regpick.config.json. Check the JSON keys and settings in the selected commit.",
            )
        };
        let bytes = tree.read(path).map_err(|_| invalid())?;
        // Only historical JSON accepts a leading UTF-8 BOM. Nothing from
        // this tree is handed to the executable configuration loader.
        let bytes = bytes.strip_prefix("\u{feff}".as_bytes()).unwrap_or(&bytes);
        let mut layer = parse(path, bytes)
            .map_err(|_| invalid())?
            .ok_or_else(invalid)?;
        defaults(&mut layer, json!(Config::default()));
        let config: Config = serde_json::from_value(layer).map_err(|_| invalid())?;
        Ok(Some(config.resolve))
    }

    pub fn load(root: &Path, inputs: &mut Inputs) -> Result<(Self, Plugins)> {
        let (mut config, mut plugins, _) = Self::read(root, inputs, None)?;
        plugins.load(root, inputs, std::mem::take(&mut config.plugins))?;
        Ok((config, plugins))
    }

    pub fn settings_only(root: &Path, inputs: &mut Inputs) -> Result<Self> {
        Self::read(root, inputs, None).map(|(config, _, _)| config)
    }

    fn read(
        root: &Path,
        inputs: &mut Inputs,
        checked: Option<(&Path, &[u8])>,
    ) -> Result<(Self, Plugins, Option<PathBuf>)> {
        let mut plugins = Plugins::new(inputs.extensions);
        let mut source = None;
        let files = discover(root)?;
        let mut settings = json!({});
        for file in &files {
            let bytes = inputs.read(file)?;
            // A settings edit validated a literal before reading inherited
            // values. Never execute a replacement module swapped in later.
            if let Some((path, original)) = checked
                && file.parent() == Some(root)
                && !file.ends_with("package.json")
                && (file != path || bytes != original)
            {
                return Err(error(
                    "Config files changed during review. Retry the command.",
                ));
            }
            let layer = match parse(file, &bytes) {
                Ok(layer) => layer,
                Err(_) if !file.extension().is_some_and(|ext| ext == "json") => {
                    Some(plugins.configuration(root, file, &bytes)?)
                }
                Err(e) => return Err(e),
            };
            if let Some(layer) = layer {
                if !layer.is_object() || !safe_keys(&layer) {
                    return Err(error(format!("Invalid config in {}.", file.display())));
                }
                source.get_or_insert_with(|| file.clone());
                let mut check = layer.clone();
                defaults(&mut check, json!(Self::default()));
                let layer_config = serde_json::from_value::<Self>(check)
                    .map_err(|e| error(format!("Invalid config in {}: {e}", file.display())))?;
                if layer_config.install.package_manager.is_empty()
                    || layer_config
                        .plugins
                        .iter()
                        .any(|entry| matches!(entry,Reference::Module(name) if name.is_empty()))
                {
                    return Err(error(format!(
                        "Invalid config in {}. Expected non-empty plugin and package manager names.",
                        file.display()
                    )));
                }
                defaults(&mut settings, layer);
            }
        }
        inputs.config_sources = Some(files);
        defaults(&mut settings, json!(Self::default()));
        let config: Self = serde_json::from_value(settings)
            .map_err(|e| error(format!("Config validation failed: {e}")))?;
        if !config.install.allow_outside_project
            && config.resolve.targets.values().any(|target| {
                target.starts_with(['/', '\\'])
                    || target == ".."
                    || target.starts_with("../")
                    || target.starts_with("..\\")
                    || target.as_bytes().get(1) == Some(&b':')
            })
        {
            return Err(error(
                "Target paths outside project are disallowed when install.allowOutsideProject is false",
            ));
        }
        Ok((config, plugins, source))
    }

    pub fn source<'a>(&'a self, name: &'a str) -> &'a str {
        self.registry
            .sources
            .get(name)
            .filter(|s| !s.is_empty())
            .map(String::as_str)
            .unwrap_or(name)
    }
}

pub fn init(args: &Invocation) -> Result<Value> {
    if !args.words.is_empty() {
        return Err(Error::validation(
            "Use init --cwd to select a project directory.",
        ));
    }
    transaction::Pending::Recover.write(args, |lock| initialize(args, lock))
}

fn initialize(args: &Invocation, lock: &crate::lock::ProjectLock) -> Result<Value> {
    let root = &args.root;
    let mut inputs = Inputs::default();
    let existing = local(root)?;
    let file = if let Some(file) = &existing {
        file.clone()
    } else {
        let package = root.join("package.json");
        let extension = if inputs.exists(&root.join("tsconfig.json"))? {
            "ts"
        } else if inputs.exists(&package)?
            && unique(&inputs.read(&package)?).is_ok_and(|p| p["type"] == "commonjs")
        {
            "cjs"
        } else {
            "mjs"
        };
        root.join(format!("regpick.config.{extension}"))
    };
    let before =
        read_regular(&file).map_err(|_| error("Use a regular local config without symlinks."))?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    if before.is_some()
        && !args.force
        && (args.approved || !args.interactive || !args.ui().replace_config(&name))
    {
        return Ok(json!({"message":format!("Skipped overwriting {name}")}));
    }
    let (prefix, suffix) = wrapper(&file);
    let content = format!(
        "{prefix}{}{suffix}\n",
        serde_json::to_string_pretty(&Config::default()).expect("config")
    );
    atomic::publish(&file, content.as_bytes(), before.map(digest), None, || {
        lock.idle()?;
        inputs.verify(root)?;
        if local(root)? != existing {
            return Err(error("Configuration changed while planning."));
        }
        Ok(())
    })?;
    Ok(json!({"message":format!("Successfully initialized {name}")}))
}
