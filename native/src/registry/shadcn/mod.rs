//! Namespaced shadcn registries. Only the consumer's components.json
//! supplies URL templates, alias paths and the target stylesheet. Resolve
//! dependency identities before applying any project-specific transform.
pub mod build;
mod config;
pub mod schema;
mod transform;
pub use config::{Discovery, Layout, discover};

use super::candidate::Candidate;
use super::{File, Item, Manifest, Origin, Reader, error};
use crate::documents::model::{Variable, css_value};
use crate::error::Result;
use crate::hash;
use crate::json::unique;
use crate::selection::{SHADCN, identifier, namespace, qualified};
use crate::state::Record;
use config::Settings;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

pub fn matches(source: &str) -> bool {
    source == SHADCN || namespace(source) || qualified(source).is_some()
}

fn qualify(name: &str, scope: Option<&str>) -> Result<String> {
    if qualified(name).is_some() {
        return Ok(name.to_owned());
    }
    if let Some(scope) = scope
        && identifier(name)
    {
        return Ok(format!("{scope}/{name}"));
    }
    Err(error(
        "Specify a component name or @namespace/name. Direct or parameterized registry dependencies are unsupported.",
    ))
}

fn document(file: &str, text: &str) -> Result<Value> {
    unique(text.trim_start_matches('\u{feff}').as_bytes())
        .map_err(|_| error(format!("Invalid JSON in {file}")))
}

pub type Tokens = BTreeMap<String, String>;
#[derive(Default, serde::Serialize)]
pub struct Variables {
    #[serde(skip_serializing_if = "Tokens::is_empty")]
    light: Tokens,
    #[serde(skip_serializing_if = "Tokens::is_empty")]
    dark: Tokens,
    #[serde(skip_serializing_if = "Tokens::is_empty")]
    theme: Tokens,
}

impl Variables {
    fn parse(raw: &Value) -> Option<Self> {
        let mut result = Self::default();
        for (mode, values) in raw.as_object()? {
            let group = match mode.as_str() {
                "light" => &mut result.light,
                "dark" => &mut result.dark,
                "theme" => &mut result.theme,
                _ => return None,
            };
            for (name, value) in values.as_object()? {
                if !name.starts_with(|c: char| c.is_ascii_alphabetic())
                    || !name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                {
                    return None;
                }
                let value = value.as_str().filter(|s| css_value(s))?;
                group.insert(name.to_owned(), value.to_owned());
            }
        }
        Some(result)
    }

    fn is_empty(&self) -> bool {
        self.light.is_empty() && self.dark.is_empty() && self.theme.is_empty()
    }

    fn bind(&self, path: &str) -> Vec<Variable> {
        [
            (":root", &self.light),
            (".dark", &self.dark),
            ("@theme", &self.theme),
        ]
        .into_iter()
        .flat_map(|(selector, group)| {
            group.iter().map(move |(key, value)| Variable {
                path: path.to_owned(),
                selector: selector.to_owned(),
                name: format!("--{key}"),
                value: value.to_owned(),
            })
        })
        .collect()
    }
}

fn decode(mut raw: Value, name: &str) -> Result<(Item, Variables)> {
    let short = qualified(name).expect("qualified item").1;
    if !raw.is_object() || raw["name"] != short || !raw["type"].is_string() {
        return Err(error(format!(
            "Expected an item named {name} with a registry type."
        )));
    }
    let invalid = || {
        error(format!(
            "Invalid shadcn item {name}. Check file and dependency fields."
        ))
    };
    if raw.get("resources").is_some() || raw.get("jsonProperties").is_some() {
        return Err(invalid());
    }
    let tokens = raw.as_object_mut().unwrap().swap_remove("cssVars");
    raw["name"] = name.into();
    let mut item = Item::parse(
        raw,
        Origin {
            adapter: "shadcn".into(),
            provider: None,
            source: name.into(),
        },
    )
    .map_err(|_| invalid())?;
    let vars = match tokens {
        None => Variables::default(),
        Some(v) => Variables::parse(&v).unwrap_or_else(|| {
            item.unsupported.push("cssVars".into());
            Variables::default()
        }),
    };
    Ok((item, vars))
}

fn installable(item: &Item) -> Result<Vec<String>> {
    item.check_supported().map_err(|e| error(e.message))?;
    if !matches!(
        item.kind.as_str(),
        "registry:ui"
            | "registry:component"
            | "registry:lib"
            | "registry:hook"
            | "registry:block"
            | "registry:page"
            | "registry:file"
            | "registry:item"
    ) {
        return Err(error(format!(
            "Unsupported shadcn item type {} in {}.",
            item.kind, item.name
        )));
    }
    item.registry_dependencies
        .iter()
        .map(|dep| {
            qualify(dep, Some("@shadcn"))
                .map_err(|e| error(format!("Cannot plan {}. {}", item.name, e.message)))
        })
        .collect()
}

#[derive(Default)]
pub struct Query<'a> {
    pub names: &'a [String],
    pub index_only: bool,
    pub candidate: Option<Candidate>,
    pub retained: HashSet<&'a str>,
}

pub struct Response {
    pub manifest: Manifest,
    pub roots: Vec<String>,
    pub layout: Option<Layout>,
    pub external: Vec<Value>,
}

/// Keep each breadth-first batch in discovery order. A candidate is
/// authoritative only for its namespace. Adjacent dependencies may come
/// from the project, a second registry, or both in the same batch.
fn fetch<'n, T>(
    reader: &mut Reader<'_>,
    settings: &Settings,
    names: impl Iterator<Item = &'n str>,
    candidate: &mut Option<Candidate>,
    parse: impl Fn(Value, &str) -> Result<T>,
) -> Result<Vec<T>> {
    let mut batch = Vec::new();
    let mut pending = Vec::new();
    let read = |file: &str, name: &str, body: Result<String>| {
        let raw = body
            .and_then(|text| document(file, &text))
            .map_err(|e| error(format!("Cannot read {name}. {}", e.message)))?;
        parse(raw, name)
    };
    for name in names {
        let (scope, short) = qualified(name).expect("qualified name");
        if let Some(catalog) = candidate.as_mut()
            && catalog.scope.as_deref() == Some(scope)
        {
            let item = catalog
                .items
                .swap_remove(short)
                .ok_or_else(|| error(format!("Missing {name} in the registry candidate.")))?;
            batch.push(Some(parse(item, name)?));
            continue;
        }
        let file = settings.location(scope, short)?;
        if file.starts_with("https://") || file.starts_with("http://") {
            pending.push((file, (batch.len(), name)));
            batch.push(None);
        } else {
            batch.push(Some(read(&file, name, reader.local(Path::new(&file)))?));
        }
    }
    let documents = reader
        .http
        .documents(pending, |(index, name), file, body| {
            Ok((index, read(file, name, body)?))
        })?;
    for (index, item) in documents {
        batch[index] = Some(item);
    }
    Ok(batch
        .into_iter()
        .map(|item| item.expect("completed batch"))
        .collect())
}

pub fn load<'a>(
    reader: &mut Reader<'_>,
    source: &str,
    mut query: Query<'_>,
    previous: impl Fn(&str) -> Option<&'a Record>,
) -> Result<Response> {
    let settings = Settings::load(reader)?;
    let scope = if namespace(source) {
        Some(source)
    } else {
        qualified(source).map(|p| p.0)
    };
    let mut roots = query
        .names
        .iter()
        .map(|name| qualify(name, scope))
        .collect::<Result<IndexSet<_>>>()?;
    if qualified(source).is_some() {
        roots.insert(source.to_owned());
    }
    let mut manifest = Manifest {
        source: if query.index_only { source } else { SHADCN }.to_owned(),
        items: IndexMap::new(),
    };
    if roots.is_empty() {
        let scope =
            scope.ok_or_else(|| error("Expected a registry namespace or component name."))?;
        let mut index = fetch(
            reader,
            &settings,
            std::iter::once(format!("{scope}/registry").as_str()),
            &mut query.candidate,
            |index, _| Ok(index),
        )?
        .pop()
        .expect("single index");
        if index.is_object() {
            index = index["items"].take();
        }
        let Value::Array(entries) = index else {
            return Err(error(format!(
                "Expected a built registry.json index for {scope}."
            )));
        };
        for entry in entries {
            let short = entry["name"]
                .as_str()
                .filter(|s| identifier(s))
                .ok_or_else(|| error(format!("Invalid index entry in {scope}")))?;
            let name = format!("{scope}/{short}");
            if !roots.insert(name.clone()) {
                return Err(error(format!("Duplicate registry item: {name}")));
            }
            if query.index_only {
                manifest.insert(decode(entry, &name)?.0)?;
            }
        }
        if query.index_only {
            return Ok(Response {
                manifest,
                roots: roots.into_iter().collect(),
                layout: None,
                external: vec![],
            });
        }
    }
    let layout = (!query.index_only)
        .then(|| settings.layout(reader))
        .transpose()?;
    // The insertion-ordered set acts as a queue and as the visited set.
    // Includes cycles without enqueuing the same logical item twice.
    let mut queue = roots.clone();
    let mut cursor = 0;
    while cursor < queue.len() {
        if queue.len() > 2000 {
            return Err(error("Registry graph exceeds 2000 items."));
        }
        let end = queue.len().min(cursor + crate::http::CONCURRENCY);
        let names = (cursor..end).map(|i| queue[i].as_str());
        let batch = fetch(reader, &settings, names, &mut query.candidate, decode)?;
        cursor = end;
        for (mut item, vars) in batch {
            if layout.is_some() {
                item.registry_dependencies = installable(&item)?;
                if !vars.is_empty() {
                    item.css_variables = vars.bind(&settings.stylesheet(!vars.theme.is_empty())?);
                }
                queue.extend(
                    item.registry_dependencies
                        .iter()
                        .filter(|d| !query.retained.contains(d.as_str()))
                        .cloned(),
                );
            }
            manifest.insert(item)?;
        }
    }
    let external = query
        .candidate
        .as_ref()
        .map(|candidate| external_dependencies(candidate, &manifest, &query.retained))
        .unwrap_or_default();
    if let Some(layout) = &layout {
        transform::transform(&mut manifest, layout, previous)?;
    }
    Ok(Response {
        manifest,
        roots: roots.into_iter().collect(),
        layout,
        external,
    })
}

pub fn external_id(candidate: &str, name: &str) -> String {
    hash::json(&["regpick.external.id.v1", candidate, name])
}

fn revision(id: &str, item: &Item) -> String {
    let mut files = item
        .files
        .iter()
        .map(|file| {
            json!([
                file.path,
                file.target.as_deref().filter(|s| !s.is_empty()),
                file.kind,
                file.content.as_deref().map(hash::hash)
            ])
            .to_string()
        })
        .collect::<Vec<_>>();
    files.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let sorted = |values: &[String]| {
        let mut out = values.to_vec();
        out.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        out
    };
    let mut data = json!([
        "regpick.external.revision.v1",
        id,
        item.kind,
        item.version,
        sorted(&item.dependencies),
        sorted(&item.dev_dependencies),
        sorted(&item.registry_dependencies),
        files
    ]);
    if !item.css_variables.is_empty() {
        let vars = item
            .css_variables
            .iter()
            .map(|v| json!([v.selector, v.name, v.value]))
            .collect::<Vec<_>>();
        data.as_array_mut().unwrap().push(Value::Array(vars));
    }
    hash::json(&data)
}

fn external_dependencies(
    candidate: &Candidate,
    manifest: &Manifest,
    retained: &HashSet<&str>,
) -> Vec<Value> {
    let mut output = BTreeMap::new();
    let outside = |name: &str| qualified(name).map(|p| p.0) != candidate.scope.as_deref();
    for item in manifest.items.values() {
        let name = item.name.as_str();
        if outside(name) {
            let id = external_id(&candidate.id, name);
            let revision = revision(&id, item);
            output.insert(name,json!({"name":name,"id":id,"status":"resolved","version":item.version,"revision":revision}));
        }
        for name in &item.registry_dependencies {
            if outside(name) && retained.contains(name.as_str()) {
                output.entry(name.as_str()).or_insert_with(||json!({"name":name,"status":"retained","id":external_id(&candidate.id,name)}));
            }
        }
    }
    output.into_values().collect()
}
