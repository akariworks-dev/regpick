//! Registry I/O ends here. Graph walks, target selection and conflict
//! decisions operate on immutable items without fetching extra manifests.
use crate::output;
pub mod candidate;
mod model;
pub mod shadcn;
pub mod validate;
use crate::config::Config;
use crate::error::{Error, Result};
use crate::graph::Graph;
use crate::http::Http;
use crate::inputs::Inputs;
use crate::invocation::Invocation;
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

fn load_error(source: &str, e: Error) -> Error {
    error(format!(
        "Cannot load registry {}: {}",
        crate::http::label(source),
        e.message
    ))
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

fn remote_adapter(source: &str) -> &'static str {
    if source.starts_with("shadcn://")
        || source.contains("ui.shadcn.com")
        || (source.contains("/r/") && source.ends_with(".json"))
    {
        "shadcn-v4"
    } else {
        "http"
    }
}

fn decode(location: &str, adapter: &str, content: &str) -> Result<(Vec<Value>, Origin)> {
    let raw = serde_json::from_str(content.strip_prefix('\u{feff}').unwrap_or(content))
        .map_err(|e| error(format!("Invalid registry JSON. {e}")))?;
    Ok((
        entries(raw)?,
        Origin {
            adapter: adapter.into(),
            provider: None,
            source: location.into(),
        },
    ))
}

fn linked(
    mut entry: Value,
    target: &str,
    (mut entries, origin): (Vec<Value>, Origin),
) -> Result<Item> {
    if entries.len() != 1 || !entries[0]["files"].is_array() {
        return Err(error(format!(
            "Expected a single inline component at {target}"
        )));
    }
    let mut component = entries.pop().expect("single item");
    if entry
        .get("name")
        .is_some_and(|n| !n.is_null() && n != "" && n != false && n != 0)
    {
        component["name"] = entry["name"].take();
    }
    Item::parse(component, origin)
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

fn file_url(item: &Item, file: &File) -> Result<String> {
    let path = file
        .url
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| file.path.as_deref().filter(|s| !s.is_empty()))
        .ok_or_else(|| error("File path or URL is missing"))?;
    remote_url(&item.origin.source, path, "file URLs")
}

pub struct Reader<'a> {
    pub root: &'a Path,
    http: Http,
    pub plugins: crate::plugins::Plugins,
    pub inputs: Inputs,
    pub history: Option<&'a crate::history::Tree>,
}

impl<'a> Reader<'a> {
    pub fn new(args: &'a Invocation, plugins: crate::plugins::Plugins) -> Result<Self> {
        Ok(Self {
            root: &args.root,
            plugins,
            inputs: Inputs::new(args.extensions),
            history: None,
            http: Http::new(args)?,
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
        if let Some(source) = self.plugins.source(source, &self.http)? {
            return Ok(source);
        }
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
            (remote_adapter(source), self.http.get(&location, true)?)
        } else {
            return Err(error(format!("No registry adapter found for: {source}")));
        };
        decode(&location, adapter, &content)
    }

    fn load(&mut self, source: &str) -> Result<(Vec<Value>, Origin)> {
        self.read(source).map_err(|e| load_error(source, e))
    }

    fn references(
        &self,
        source: &str,
        manifest: &mut Manifest,
        tasks: Vec<(String, (Value, &'static str))>,
    ) -> Result<()> {
        let items = self
            .http
            .documents(tasks, |(entry, adapter), target, body| {
                let result = body
                    .and_then(|text| decode(target, adapter, &text))
                    .map_err(|e| load_error(target, e))?;
                linked(entry, target, result)
            })
            .map_err(|e| error(format!("Invalid item in {source}: {}", e.message)))?;
        for item in items {
            manifest.insert(item)?;
        }
        Ok(())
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
        let invalid = |e: Error| error(format!("Invalid item in {source}: {}", e.message));
        let mut pending = Vec::new();
        for entry in raw {
            let mut target = reference(&entry, &origin.source).map_err(invalid)?;
            if let Some(remote) = target.take_if(|location| !local_source(location)) {
                if self.history.is_some() && local_source(&origin.source) {
                    return Err(invalid(error(
                        "Historical local registries cannot supply remote references. Select the registry URL directly.",
                    )));
                }
                let adapter = remote_adapter(&remote);
                let location = manifest_location(&remote).map_err(invalid)?;
                pending.push((location, (entry, adapter)));
                if pending.len() == crate::http::CONCURRENCY {
                    self.references(source, &mut manifest, std::mem::take(&mut pending))?;
                }
                continue;
            }
            if !pending.is_empty() {
                self.references(source, &mut manifest, std::mem::take(&mut pending))?;
            }
            let item = match target {
                Some(target) => linked(entry, &target, self.load(&target).map_err(invalid)?),
                None => Item::parse(entry, origin.clone()),
            };
            manifest.insert(item.map_err(invalid)?)?;
        }
        self.references(source, &mut manifest, pending)?;
        self.plugins.resolve(&mut manifest)?;
        Ok(manifest)
    }

    /// Planning needs every file. An error aborts the remaining requests
    /// even if an earlier response is still in flight.
    pub fn files<'i, T>(
        &mut self,
        jobs: impl IntoIterator<Item = (&'i Item, &'i File, T)>,
        visit: impl FnMut(&'i Item, &'i File, T, Arc<str>) -> Result<()>,
    ) -> Result<()> {
        self.read_files(jobs, std::convert::identity, visit)
    }

    /// Validation reports failures as data in the original file order.
    fn inspect_files<'i, T>(
        &mut self,
        jobs: impl IntoIterator<Item = (&'i Item, &'i File, T)>,
        visit: impl FnMut(&'i Item, &'i File, T, Result<Arc<str>>) -> Result<()>,
    ) -> Result<()> {
        self.read_files(jobs, Ok, visit)
    }

    /// Keep inline and local files synchronous. Remote runs share the
    /// bounded HTTP window and deliver decoded results to the same visitor.
    fn read_files<'i, T, C>(
        &mut self,
        jobs: impl IntoIterator<Item = (&'i Item, &'i File, T)>,
        decode: impl Fn(Result<Arc<str>>) -> Result<C> + Copy,
        mut visit: impl FnMut(&'i Item, &'i File, T, C) -> Result<()>,
    ) -> Result<()> {
        let remote = |item: &Item, file: &File| {
            file.content.is_none() && matches!(item.origin.adapter.as_ref(), "http" | "shadcn-v4")
        };
        let failure = |item: &Item, e: Error| {
            error(format!(
                "[{}] loadFileContent failed: {}",
                item.origin.adapter, e.message
            ))
        };
        let mut jobs = jobs.into_iter().peekable();
        while let Some((item, file, ctx)) = jobs.next() {
            crate::runtime::check()?;
            if let Some(content) = &file.content {
                visit(item, file, ctx, decode(Ok(content.clone()))?)?;
            } else if remote(item, file) {
                let rest = std::iter::from_fn(|| jobs.next_if(|(i, f, _)| remote(i, f)));
                let http = &self.http;
                let tasks = std::iter::once((item, file, ctx)).chain(rest).map(
                    |(item, file, ctx)| async move {
                        let result = match file_url(item, file) {
                            Ok(url) => http.fetch(&url, false).await,
                            Err(e) => Err(e),
                        };
                        let content = decode(result.map(Arc::from).map_err(|e| failure(item, e)))?;
                        Ok((item, file, ctx, content))
                    },
                );
                crate::http::ordered(tasks, |(item, file, ctx, content)| {
                    visit(item, file, ctx, content)
                })?;
            } else {
                let content = match item.origin.adapter.as_ref() {
                    "directory" | "file" => file
                        .path
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| error("File path is missing"))
                        .and_then(|path| {
                            self.local(&directory(&item.origin.source).join(relative_path(path)))
                        }),
                    _ => Err(error("Source plugins require inline file content.")),
                };
                visit(
                    item,
                    file,
                    ctx,
                    decode(content.map(Arc::from).map_err(|e| failure(item, e)))?,
                )?;
            }
        }
        Ok(())
    }
}

pub fn list(args: &Invocation) -> Result<Value> {
    if args.words.len() > 1 || args.words.first().is_some_and(|s| s.trim().is_empty()) {
        return Err(Error::validation("Expected at most one registry for list."));
    }
    let (config, plugins) = Config::load(&args.root, &mut Inputs::new(args.extensions))?;
    let name = args
        .words
        .first()
        .or_else(|| config.registry.sources.keys().next())
        .ok_or_else(|| {
            Error::validation("Specify a registry for list or configure a registry source.").hint(
                "Try regpick list ./registry.json or run regpick demo for an offline example.",
            )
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
    output::line!(
        "Registry loaded ({})",
        crate::cli::count(components.len(), "item")
    );
    for item in components {
        output::line!(
            "- {} [{}]",
            crate::prompt::label(item["name"].as_str().unwrap_or_default()),
            crate::prompt::label(item["type"].as_str().unwrap_or_default())
        );
    }
}
