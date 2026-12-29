//! Data-only components.json and bounded project-local tsconfig inheritance.
//! External presets and executable project modules cannot supply mappings.
use super::{Reader, error};
use crate::error::Result;
use crate::paths::slashes;
use crate::prefix::Prefixes;
use crate::selection::identifier;
use jsonc_parser::{ParseOptions, parse_to_serde_value};
use path_clean::PathClean;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use url::Url;

pub fn safe(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\0', '\\', ':'])
        && !path.starts_with('/')
        && !path
            .split('/')
            .any(|p| p == ".." || p.eq_ignore_ascii_case(".git"))
}

fn probe(reader: &mut Reader<'_>, file: &str) -> Result<bool> {
    if reader.history.is_some_and(|tree| tree.has(file)) {
        return Ok(true);
    }
    reader.inputs.probe(&reader.root.join(file))
}

fn read_paths(reader: &mut Reader<'_>) -> Result<Mapping> {
    let mut external = false;
    for start in ["tsconfig.json", "tsconfig.app.json", "jsconfig.json"] {
        if !probe(reader, start)? {
            continue;
        }
        let mut file = start.to_owned();
        let mut seen = HashSet::new();
        let (mut base, mut paths, mut origin) = (None, None, PathBuf::new());
        loop {
            let inherited = !seen.is_empty();
            if !seen.insert(file.clone()) {
                return Err(error(format!("Circular compiler configuration: {file}")));
            }
            if seen.len() > 16 {
                return Err(error("Too many inherited compiler configurations."));
            }
            let text = if inherited {
                let fail = || {
                    error(format!(
                        "Cannot read inherited configuration {file}. Check the file and avoid links."
                    ))
                };
                let path = reader.root.join(&file);
                if let Some(tree) = reader.history {
                    // A missing inherited preset cannot be supplied by a
                    // later checkout as evidence for an installation.
                    if !tree.has(&path) {
                        return Err(fail());
                    }
                } else {
                    // Inherited configs bind both inspected locations to the
                    // approval, as well as the bytes read at the destination.
                    reader.inputs.exists(reader.root).map_err(|_| fail())?;
                    reader.inputs.exists(&path).map_err(|_| fail())?;
                    let target = &reader.inputs.locations[&path];
                    if !target.regular || target.resolved != path {
                        return Err(fail());
                    }
                }
                reader.local(&path).map_err(|_| fail())?
            } else {
                reader.local(Path::new(&file))?
            };
            let options = ParseOptions {
                allow_comments: true,
                allow_trailing_commas: true,
                allow_loose_object_property_names: false,
                allow_missing_commas: false,
                allow_single_quoted_strings: false,
                allow_hexadecimal_numbers: false,
                allow_unary_plus_numbers: false,
                allow_bare_decimal_point_numbers: false,
                allow_non_finite_numbers: false,
                allow_extended_string_escapes: false,
            };
            let mut cfg: Value =
                parse_to_serde_value(text.trim_start_matches('\u{feff}'), &options)
                    .map_err(|_| error(format!("Invalid {file}")))?;
            if !cfg.is_object() {
                return Err(error(format!("Invalid {file}")));
            }
            let dir = Path::new(&file).parent().unwrap_or(Path::new(""));
            if let Some(opts) = cfg
                .get_mut("compilerOptions")
                .and_then(Value::as_object_mut)
            {
                if let Some(v) = opts.remove("paths") {
                    let Value::Object(v) = v else {
                        return Err(error(format!("Invalid compilerOptions.paths in {file}")));
                    };
                    if paths.is_none() {
                        paths = Some(v);
                        origin = dir.to_owned();
                    }
                }
                if base.is_none()
                    && let Some(s) = opts.get("baseUrl").and_then(Value::as_str)
                {
                    base = Some(dir.join(s));
                }
            }
            let Some(parent) = cfg["extends"]
                .as_str()
                .filter(|s| s.starts_with("./") || s.starts_with("../"))
            else {
                break;
            };
            if paths.is_some() && base.is_some() {
                break;
            }
            let parent = if parent.ends_with(".json") {
                parent.to_owned()
            } else {
                format!("{parent}.json")
            };
            let name = slashes(&dir.join(parent).clean());
            if !safe(&name)
                || name
                    .split('/')
                    .any(|s| s.eq_ignore_ascii_case("node_modules"))
            {
                external = true;
                break;
            }
            file = name;
        }
        if let Some(paths) = paths {
            return Ok(Mapping::new(reader.root, base.unwrap_or(origin), paths));
        }
    }
    Err(error(if external {
        "Inherited compiler configuration must stay inside the project. Declare compilerOptions.paths locally."
    } else {
        "Declare compilerOptions.paths for components.json aliases in tsconfig.json or jsconfig.json."
    }))
}

#[derive(Debug)]
struct Mapping {
    root: PathBuf,
    base: PathBuf,
    exact: Map<String, Value>,
    wildcard: Prefixes<Value>,
}

impl Mapping {
    fn new(root: &Path, base: PathBuf, paths: Map<String, Value>) -> Self {
        let mut exact = Map::new();
        let mut wildcard = Prefixes::default();
        for (key, value) in paths {
            if key.ends_with("/*") {
                wildcard.insert(&key[..key.len() - 1], value);
            } else {
                exact.insert(key, value);
            }
        }
        Self {
            root: root.to_owned(),
            base,
            exact,
            wildcard,
        }
    }

    fn expand(&self, name: &str) -> Result<String> {
        let invalid = || {
            error(format!(
                "Expected one compilerOptions.paths mapping for {name}."
            ))
        };
        let (rules, suffix) = if let Some(rules) = self.exact.get(name) {
            (rules, None)
        } else {
            let (rules, rest) = self.wildcard.longest(name).ok_or_else(invalid)?;
            (rules, Some(rest))
        };
        let [Value::String(pattern)] = rules.as_array().ok_or_else(invalid)?.as_slice() else {
            return Err(invalid());
        };
        let target = if let Some(suffix) = suffix {
            pattern.replacen('*', suffix, 1)
        } else if pattern.contains('*') {
            return Err(error(format!(
                "Unexpected wildcard in exact alias target for {name}."
            )));
        } else {
            pattern.clone()
        };
        let absolute = self.root.join(&self.base).join(target).clean();
        let fail = || error(format!("Unsafe alias target for {name}."));
        let path = slashes(absolute.strip_prefix(&self.root).map_err(|_| fail())?);
        if !safe(&path) || path.contains('*') {
            return Err(fail());
        }
        Ok(path)
    }
}

#[derive(Debug)]
pub struct Layout {
    pub aliases: std::collections::HashMap<&'static str, String>,
    mapping: Mapping,
    pub src: bool,
    pub rsc: bool,
}

impl Layout {
    /// Publication cannot consult a consumer's paths, configuration or disk.
    pub(super) fn publication() -> Self {
        let aliases = [
            ("components", "@/components"),
            ("ui", "@/components/ui"),
            ("lib", "@/lib"),
            ("hooks", "@/hooks"),
            ("utils", "@/lib/utils"),
        ];
        Self {
            aliases: aliases.into_iter().map(|(k, v)| (k, v.into())).collect(),
            mapping: Mapping::new(
                Path::new(""),
                PathBuf::new(),
                Map::from_iter([("@/*".into(), serde_json::json!(["src/*"]))]),
            ),
            src: true,
            rsc: true,
        }
    }

    pub fn directory(&self, group: &str) -> Result<String> {
        self.mapping.expand(&self.aliases[group])
    }

    pub fn resolve(&self, name: &str) -> Result<Option<String>> {
        if !safe(name)
            || name == self.aliases["utils"]
            || name.chars().skip(1).any(|c| matches!(c, '?' | '#'))
            || !self
                .aliases
                .values()
                .any(|a| name.strip_prefix(a).is_some_and(|s| s.starts_with('/')))
        {
            return Ok(None);
        }
        self.mapping.expand(name).map(Some)
    }
}

pub struct Discovery {
    pub directory: String,
    pub names: Vec<String>,
    pub scopes: Vec<String>,
}

/// Suggest names from regular files only. Do not fetch a registry or
/// execute configuration modules until the user has made a selection.
pub fn discover(args: &crate::invocation::Invocation) -> Result<Discovery> {
    let mut reader = Reader::new(args, crate::plugins::Plugins::default())?;
    let settings = Settings::load(&mut reader)?;
    let directory = settings.layout(&mut reader)?.directory("ui")?;
    let dir = args.root.join(&directory);
    if !dir.starts_with(&args.root) || crate::paths::canonical(&dir)? != dir {
        return Err(error("Cannot scan a linked UI directory."));
    }
    let mut names = HashSet::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let filename = entry.file_name();
        let Some(file) = filename.to_str() else {
            continue;
        };
        if let Some(name) = file
            .strip_suffix(".tsx")
            .or_else(|| file.strip_suffix(".ts"))
            && !file.ends_with(".d.ts")
            && identifier(name)
            && entry.file_type()?.is_file()
        {
            names.insert(name.to_owned());
        }
    }
    let mut names = names.into_iter().collect::<Vec<_>>();
    names.sort_unstable();
    let mut scopes = vec!["@shadcn".into()];
    if let Some(registries) = settings.config["registries"].as_object() {
        scopes.extend(
            registries
                .keys()
                .filter(|s| s.as_str() != "@shadcn" && crate::selection::namespace(s))
                .cloned(),
        );
    }
    Ok(Discovery {
        directory,
        names,
        scopes,
    })
}

pub struct Settings {
    config: Value,
    style: String,
}

fn enabled(v: &Value) -> bool {
    !v.is_null() && v != false && v != "" && v != 0
}

impl Settings {
    pub fn load(reader: &mut Reader<'_>) -> Result<Self> {
        if !probe(reader, "components.json")? {
            return Err(error(
                "A shadcn registry name requires components.json in the project root.",
            ).hint("Set up shadcn first (npx shadcn@latest init). Regpick init only configures Regpick. Try regpick demo without shadcn."));
        }
        let file = "components.json";
        let mut config = super::document(file, &reader.local(Path::new(file))?)?;
        let invalid = || error("Invalid components.json.");
        let settings = config.as_object_mut().ok_or_else(invalid)?;
        if reader.history.is_some_and(|tree| tree.has(file)) {
            // Git describes the installation layout. Only the live project
            // may select registry hosts, including overrides of @shadcn.
            // Observe those bytes again before committing any tracked bases.
            let bytes = reader
                .inputs
                .read(&reader.root.join(file))
                .map_err(|_| invalid())?;
            let mut live =
                super::document(file, std::str::from_utf8(&bytes).map_err(|_| invalid())?)?;
            let registries = live
                .as_object_mut()
                .ok_or_else(invalid)?
                .remove("registries");
            settings.remove("registries");
            if let Some(value) = registries {
                settings.insert("registries".into(), value);
            }
        }
        let style = match &config["style"] {
            Value::Null => "new-york",
            Value::String(s) if identifier(s) => s.as_str(),
            _ => return Err(error("Invalid style in components.json.")),
        };
        if config.get("registries").is_some_and(|v| !v.is_object()) {
            return Err(error("Invalid registries in components.json."));
        }
        let style = if style == "new-york" && config["tailwind"]["config"] == "" {
            "new-york-v4"
        } else {
            style
        };
        Ok(Self {
            style: style.to_owned(),
            config,
        })
    }

    pub fn location(&self, scope: &str, name: &str) -> Result<String> {
        let fail = || {
            error(format!(
                "Expected a public HTTP(S) URL or project-relative path with {{name}} and no credentials for {scope}."
            ))
        };
        let template = match self.config["registries"].get(scope) {
            None if scope == "@shadcn" && name == "registry" => {
                return Ok("https://ui.shadcn.com/r/index.json".into());
            }
            None if scope == "@shadcn" => "https://ui.shadcn.com/r/styles/{style}/{name}.json",
            None => {
                return Err(error(format!(
                    "Missing registry {scope} in components.json."
                )));
            }
            Some(Value::Object(spec)) => {
                if spec.keys().any(|key| key != "url") {
                    return Err(error(format!(
                        "Registry headers and parameters are unsupported for {scope}. Use a local mirror."
                    )));
                }
                spec.get("url").and_then(Value::as_str).ok_or_else(fail)?
            }
            Some(value) => value.as_str().ok_or_else(fail)?,
        };
        if template.matches("{name}").count() != 1 {
            return Err(fail());
        }
        let target = template
            .replace("{name}", name)
            .replace("{style}", &self.style);
        if target.contains(['{', '}', '$', '?', '#', '\\']) || target.contains(char::is_whitespace)
        {
            return Err(fail());
        }
        if target
            .get(..7)
            .is_some_and(|s| s.eq_ignore_ascii_case("http://"))
            || target
                .get(..8)
                .is_some_and(|s| s.eq_ignore_ascii_case("https://"))
        {
            let authority = template
                .split_once("://")
                .and_then(|(_, s)| s.split_once('/'))
                .map(|(s, _)| s)
                .ok_or_else(fail)?;
            let url = Url::parse(&target).map_err(|_| fail())?;
            if !url.username().is_empty()
                || url.password().is_some()
                || authority.contains(['{', '}'])
                || authority.is_empty()
            {
                return Err(fail());
            }
            return Ok(url.into());
        }
        if !safe(&target) {
            return Err(fail());
        }
        Ok(target)
    }

    pub fn layout(&self, reader: &mut Reader<'_>) -> Result<Layout> {
        let cfg = &self.config;
        if cfg["tsx"] == false
            || enabled(&cfg["rtl"])
            || enabled(&cfg["tailwind"]["prefix"])
            || cfg["tailwind"]["cssVariables"] == false
        {
            return Err(error(
                "Unsupported shadcn transform in components.json. Use TSX, CSS variables, no RTL and no Tailwind prefix.",
            ));
        }
        let values = cfg["aliases"]
            .as_object()
            .ok_or_else(|| error("Missing aliases in components.json."))?;
        let alias = |key: &str, fallback: Option<String>| {
            let value = match values.get(key) {
                Some(Value::Null) | None => fallback,
                Some(v) => v.as_str().map(String::from),
            };
            value
                .filter(|s| safe(s) && !s.ends_with('/') && !s.contains(char::is_whitespace))
                .ok_or_else(|| error(format!("Invalid alias for {key} in components.json.")))
        };
        let components = alias("components", None)?;
        let utils = alias("utils", None)?;
        let parent = |s: &str| {
            s.rsplit_once('/')
                .map_or_else(|| ".".into(), |(p, _)| p.to_owned())
        };
        let aliases = std::collections::HashMap::from([
            ("ui", alias("ui", Some(format!("{components}/ui")))?),
            ("lib", alias("lib", Some(parent(&utils)))?),
            (
                "hooks",
                alias(
                    "hooks",
                    Some(slashes(
                        &Path::new(&parent(&components)).join("hooks").clean(),
                    )),
                )?,
            ),
            ("components", components),
            ("utils", utils),
        ]);
        let mapping = read_paths(reader)?;
        let src = mapping.expand(&aliases["components"])?.starts_with("src/");
        Ok(Layout {
            aliases,
            mapping,
            src,
            rsc: cfg["rsc"] != false,
        })
    }

    pub fn stylesheet(&self, theme: bool) -> Result<String> {
        let tw = &self.config["tailwind"];
        if theme && tw["config"] != "" {
            return Err(error(
                "cssVars.theme requires Tailwind v4 with an empty tailwind.config in components.json.",
            ));
        }
        let sheet = tw["css"]
            .as_str()
            .filter(|s| safe(s) && s.ends_with(".css") && !s.chars().any(|c| c < ' '))
            .ok_or_else(|| {
                error("cssVars requires a project-relative tailwind.css in components.json.")
            })?;
        Ok(slashes(&Path::new(sheet).clean()))
    }
}
