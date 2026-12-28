//! Registry I/O ends here. Graph walks, target selection and conflict
//! decisions operate on immutable items without fetching extra manifests.
pub mod candidate;
mod model;
pub mod shadcn;
pub mod validate;
use crate::cli::{Args, field};
use crate::config::Config;
use crate::error::{Error, Result};
use crate::graph::Graph;
use crate::http::Http;
use crate::inputs::Inputs;
use crate::paths::{local_source, manifest_location, relative_path};
use indexmap::IndexMap;
pub use model::{File, Item, Origin};
use path_clean::PathClean;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use url::Url;

fn error(message: impl Into<String>) -> Error {
    Error::new("RegistryError", message)
}

pub struct Manifest {
    pub source: String,
    pub items: IndexMap<String, Item>,
}

impl Manifest {
    pub fn check_resources(&self) -> Result<()> {
        for item in self.items.values() {
            if let Some(resource) = item.resources.first() {
                return Err(error(format!(
                    "Missing resource definition for {} in {} resources[0].",
                    resource.kind, item.name
                )));
            }
        }
        Ok(())
    }

    pub fn graph(&self) -> Graph<'_> {
        Graph::new(
            self.items
                .values()
                .map(|item| (item.name.as_str(), item.registry_dependencies.as_slice())),
        )
    }

    pub fn ordered<'a>(
        &'a self,
        roots: &[String],
        retained: &HashSet<&str>,
    ) -> Result<Vec<&'a Item>> {
        let start = roots
            .iter()
            .map(|n| {
                self.items
                    .get_key_value(n)
                    .map(|(key, _)| key.as_str())
                    .ok_or_else(|| error(format!("Component not found: {n}")))
            })
            .collect::<Result<Vec<_>>>()?;
        let walk = self.graph().walk(start, retained);
        walk.reject_cycle()?;
        if let Some(name) = walk
            .ordered
            .iter()
            .find(|&&name| !self.items[name].valid_name())
        {
            let index = self.items.get_index_of(*name).expect("walked node");
            return Err(error(format!(
                "Missing component name or title at items[{index}] in {}.",
                self.source
            )));
        }
        Ok(walk
            .install_order(&self.source)?
            .into_iter()
            .map(|key| &self.items[key])
            .collect())
    }

    pub fn insert(&mut self, item: Item) -> Result<()> {
        if self.items.contains_key(&item.name) {
            return Err(error(format!("Duplicate registry item: {}", item.name)));
        }
        self.items.insert(item.name.clone(), item);
        Ok(())
    }
}

pub fn entries(value: Value) -> Result<Vec<Value>> {
    match value {
        Value::Array(items) => Ok(items),
        Value::Object(mut object) if object.get("items").is_some_and(Value::is_array) => {
            let Some(Value::Array(items)) = object.remove("items") else {
                unreachable!()
            };
            Ok(items)
        }
        obj @ Value::Object(_)
            if obj["files"].is_array()
                && obj
                    .get("name")
                    .is_none_or(|s| s.as_str().is_some_and(|s| !s.is_empty())) =>
        {
            Ok(vec![obj])
        }
        _ => Err(error(
            "Unsupported manifest. Expected an array of items, an items array, or a component with files.",
        )),
    }
}

fn remote_url(source: &str, reference: &str, kind: &str) -> Result<String> {
    let url = Url::parse(source)
        .and_then(|u| u.join(reference))
        .map_err(|_| error("Invalid URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(error(format!("Remote registries require HTTP(S) {kind}")));
    }
    Ok(url.into())
}

fn directory(file: &str) -> &Path {
    Path::new(file).parent().unwrap_or_else(|| Path::new("."))
}

fn reference(item: &Value, source: &str) -> Result<Option<String>> {
    if item.get("files").is_some() {
        return Ok(None);
    }
    for key in ["url", "href", "path"] {
        let Some(value) = item.get(key) else {
            continue;
        };
        if item.get("resources").is_some() {
            return Err(error(
                "Error: Declare resources on the referenced component.",
            ));
        }
        let locator = value
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| error(format!("Error: Invalid registry reference: {key}")))?;
        if !local_source(source) {
            return remote_url(source, locator, "references")
                .map(Some)
                .map_err(|e| error(format!("Error: {}", e.message)));
        }
        if ["http://", "https://", "file://"]
            .iter()
            .any(|prefix| locator.starts_with(prefix))
            || Path::new(locator).is_absolute()
        {
            return Ok(Some(locator.into()));
        }
        if !local_source(locator) {
            return Err(error("Error: Unsupported registry reference"));
        }
        return Ok(Some(
            directory(source)
                .join(relative_path(locator))
                .clean()
                .to_string_lossy()
                .into_owned(),
        ));
    }
    Ok(None)
}

pub struct Reader<'a> {
    pub root: &'a Path,
    http: Http,
    pub plugins: crate::plugins::Plugins,
    pub inputs: Inputs,
    pub history: Option<&'a crate::history::Tree>,
}

impl<'a> Reader<'a> {
    pub fn new(args: &'a Args, plugins: crate::plugins::Plugins) -> Result<Self> {
        Ok(Self {
            root: &args.root,
            plugins,
            inputs: Inputs::default(),
            history: None,
            http: Http::new(&args.root, args.has("cache"), args.has("offline"))?,
        })
    }

    fn local(&mut self, file: &Path) -> Result<String> {
        let path = self.root.join(file).clean();
        let data = if let Some(history) = self.history
            && history.has(&path)
        {
            history.read(&path)?
        } else {
            self.inputs
                .read(&path)
                .map_err(|_| error(format!("Failed to read file: {}", path.display())))?
        };
        String::from_utf8(data).map_err(|_| error("Expected valid UTF-8 text."))
    }

    fn read(&mut self, source: &str) -> Result<(Vec<Value>, Origin)> {
        let location = manifest_location(source)?;
        let (adapter, content) = if local_source(source) {
            let is_dir = !source.ends_with(".json");
            if is_dir
                && !self.history.is_some_and(|tree| tree.has(&location))
                && !self.inputs.probe(&self.root.join(&location).clean())?
            {
                let parent = directory(&location)
                    .to_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(".");
                return Err(error(format!(
                    "No registry.json found in directory: {parent}"
                )));
            }
            (
                if is_dir { "directory" } else { "file" },
                self.local(Path::new(&location))?,
            )
        } else if source.starts_with("http://")
            || source.starts_with("https://")
            || source.starts_with("shadcn://")
        {
            let shadcn = source.starts_with("shadcn://")
                || source.contains("ui.shadcn.com")
                || (source.contains("/r/") && source.ends_with(".json"));
            (
                if shadcn { "shadcn-v4" } else { "http" },
                self.http.get(&location, true)?,
            )
        } else {
            return Err(error(format!("No registry adapter found for: {source}")));
        };
        let raw = serde_json::from_str(content.strip_prefix('\u{feff}').unwrap_or(&content))
            .map_err(|e| error(format!("Invalid registry JSON. {e}")))?;
        Ok((
            entries(raw)?,
            Origin {
                adapter,
                source: location.into(),
            },
        ))
    }

    fn load(&mut self, source: &str) -> Result<(Vec<Value>, Origin)> {
        self.read(source)
            .map_err(|e| error(format!("Cannot load registry {source}: {}", e.message)))
    }

    fn item(&mut self, mut value: Value, origin: &Origin) -> Result<Item> {
        let Some(target) = reference(&value, &origin.source)? else {
            return Item::parse(value, origin.clone());
        };
        if self.history.is_some() && local_source(&origin.source) && !local_source(&target) {
            return Err(error(
                "Historical local registries cannot supply remote references. Select the registry URL directly.",
            ));
        }
        let (mut entries, meta) = self.load(&target)?;
        if entries.len() != 1 || !entries[0]["files"].is_array() {
            return Err(error(format!(
                "Expected a single inline component at {target}"
            )));
        }
        let mut component = entries.pop().expect("single item");
        if value
            .get("name")
            .is_some_and(|n| !n.is_null() && n != "" && n != false && n != 0)
        {
            component["name"] = value["name"].take();
        }
        Item::parse(component, meta)
    }

    pub fn manifest(&mut self, source: &str) -> Result<Manifest> {
        if shadcn::matches(source) {
            return Ok(shadcn::load(self, source, shadcn::Query::default(), |_| None)?.manifest);
        }
        let (raw, origin) = self.load(source)?;
        let mut manifest = Manifest {
            source: origin.source.to_string(),
            items: IndexMap::with_capacity(raw.len()),
        };
        for entry in raw {
            let item = self
                .item(entry, &origin)
                .map_err(|e| error(format!("Invalid item in {source}: {}", e.message)))?;
            manifest.insert(item)?;
        }
        manifest.check_resources()?;
        Ok(manifest)
    }

    fn external(&mut self, file: &File, origin: &Origin) -> Result<String> {
        let path = file.path.as_deref().filter(|s| !s.is_empty());
        match origin.adapter {
            "http" | "shadcn-v4" => {
                let reference = file
                    .url
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or(path)
                    .ok_or_else(|| error("File path or URL is missing"))?;
                let url = remote_url(&origin.source, reference, "file URLs")?;
                self.http.get(&url, false)
            }
            "directory" | "file" => {
                let path = path.ok_or_else(|| error("File path is missing"))?;
                self.local(&directory(&origin.source).join(relative_path(path)))
            }
            _ => Err(error("Source plugins require inline file content.")),
        }
    }

    pub fn content(&mut self, item: &Item, file: &File) -> Result<Arc<str>> {
        if let Some(content) = &file.content {
            return Ok(content.clone());
        }
        self.external(file, &item.origin)
            .map(Arc::from)
            .map_err(|e| {
                error(format!(
                    "[{}] loadFileContent failed: {}",
                    item.origin.adapter, e.message
                ))
            })
    }
}

pub fn list(args: &Args) -> Result<Value> {
    if args.words.len() > 1 || args.words.first().is_some_and(|s| s.trim().is_empty()) {
        return Err(Error::validation("Expected at most one registry for list."));
    }
    let (config, plugins) = Config::load(&args.root, &mut Inputs::default())?;
    let name = args
        .words
        .first()
        .or_else(|| config.registry.sources.keys().next())
        .ok_or_else(|| {
            Error::validation("Specify a registry for list or configure a registry source.")
        })?;
    let mut reader = Reader::new(args, plugins)?;
    let source = config.source(name);
    let manifest = if shadcn::matches(source) {
        shadcn::load(
            &mut reader,
            source,
            shadcn::Query {
                index_only: true,
                ..Default::default()
            },
            |_| None,
        )?
        .manifest
    } else {
        reader.manifest(source)?
    };
    let components: Vec<_> = manifest
        .items
        .values()
        .map(|item| json!({"name":item.name,"type":item.kind,"version":item.version}))
        .collect();
    Ok(
        json!({"schemaVersion":1,"command":"list","status":"ok","source":manifest.source,"components":components}),
    )
}

pub fn render(value: &Value) {
    let components = value["components"].as_array().expect("registry list");
    println!("Registry loaded ({} items)", components.len());
    for item in components {
        println!(
            "- {} [{}]",
            field(item["name"].as_str().unwrap_or_default()),
            field(item["type"].as_str().unwrap_or_default())
        );
    }
}
