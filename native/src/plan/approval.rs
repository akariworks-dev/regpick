//! Canonical evidence shared with the npm v1 preview protocol. Operation
//! targets are relative. Drafts and inspections additionally bind the checkout.
//! Timestamps are omitted. The previous lockfile is bound by its digest.
mod record;
use super::change::Change;
use super::installation::Prepared;
use super::request::{Kind, Request};
use super::session::Session;
use crate::hash::hash;
use crate::inputs::Inputs;
use crate::paths::slashes;
use crate::state::State;
use crate::transaction::{Mutation, Target};
pub(super) use record::{Tracking, removal};
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::path::Path;

fn relative(root: &Path, file: &Path) -> String {
    slashes(&pathdiff::diff_paths(file, root).unwrap_or_else(|| file.into()))
}

fn observations(snapshot: &Inputs, path: impl Fn(&Path) -> String) -> Value {
    let mut files = Map::new();
    for (name, file) in &snapshot.files {
        files.insert(
            path(name),
            json!({"resolved":path(&file.resolved),"hash":hex::encode(file.hash)}),
        );
    }
    let mut locations = Map::new();
    for (name, loc) in &snapshot.locations {
        locations.insert(
            path(name),
            json!({"resolved":path(&loc.resolved),"exists":loc.exists,"regular":loc.regular}),
        );
    }
    let mut probes = Map::new();
    for (name, exists) in &snapshot.probes {
        probes.insert(path(name), json!(exists));
    }
    let modules = snapshot
        .modules
        .iter()
        .map(|m| json!({"specifier":m.specifier,"file":path(&m.file)}))
        .collect::<Vec<_>>();
    json!({"files":files,"locations":locations,"probes":probes,"modules":modules})
}

fn inputs(snapshot: &Inputs, root: &Path) -> Value {
    let mut evidence = observations(snapshot, |file| relative(root, file));
    let files = evidence["files"].as_object_mut().expect("input files");
    if let Some(sources) = &snapshot.config_sources {
        let mut configs = vec![];
        for file in sources {
            let name = relative(root, file);
            if name.starts_with("../")
                && let Some(input) = snapshot.files.get(file)
            {
                files.swap_remove(&name);
                configs.push(json!({"inherited":file.file_name().unwrap_or_default().to_string_lossy(),"hash":hex::encode(input.hash),"resolved":relative(file.parent().unwrap_or(root),&input.resolved)}));
            } else {
                configs.push(name.into());
            }
        }
        evidence["configSources"] = Value::Array(configs);
    }
    evidence
}

fn project(session: &Session) -> Value {
    let mut value = json!(session.config);
    value["plugins"] = json!(session.plugins.definitions());
    value
        .as_object_mut()
        .expect("config")
        .swap_remove("$schema");
    value
}

/// Drafts bind the effective config and the registry inputs in this checkout.
/// A repair to package.json may unblock planning after a file decision. The
/// final plan additionally binds the actual file bytes and package execution.
pub(super) fn draft_inputs(session: &Session) -> Value {
    let mut inputs = observations(&session.inputs, |path| path.to_string_lossy().into_owned());
    let mut sources = inputs
        .as_object_mut()
        .expect("input metadata")
        .swap_remove("files")
        .expect("input files");
    for name in session.inputs.config_sources.iter().flatten() {
        sources
            .as_object_mut()
            .expect("input files")
            .swap_remove(name.to_string_lossy().as_ref());
    }
    inputs["sources"] = sources;
    inputs["config"] = project(session);
    inputs
}

fn js_index(name: &str) -> Option<u32> {
    if name.starts_with('+') || (name.starts_with('0') && name.len() > 1) {
        return None;
    }
    name.parse::<u32>().ok().filter(|&n| n < u32::MAX)
}

fn js_order(left: &str, right: &str) -> Ordering {
    match (js_index(left), js_index(right)) {
        (Some(l), Some(r)) => l.cmp(&r),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        _ => left.encode_utf16().cmp(right.encode_utf16()),
    }
}

/// Sort borrowed keys only. Feed the canonical stream directly into SHA-256.
/// JS enumerates integer-index properties first, irrespective of insertion order.
pub(super) struct Canonical<'a>(pub(super) &'a Value);
impl Serialize for Canonical<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self.0 {
            Value::Array(values) => s.collect_seq(values.iter().map(Canonical)),
            Value::Object(object) => {
                let mut entries: Vec<_> = object.iter().collect();
                entries.sort_unstable_by(|(l, _), (r, _)| js_order(l, r));
                let mut map = s.serialize_map(Some(entries.len()))?;
                for (key, value) in entries {
                    map.serialize_entry(key, &Canonical(value))?;
                }
                map.end()
            }
            value => value.serialize(s),
        }
    }
}

fn ordered(values: &[String]) -> Vec<&str> {
    let mut names: Vec<_> = values.iter().map(String::as_str).collect();
    names.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

/// Keep the large arrays out of a second JSON tree. Each element lives
/// only until its canonical bytes have entered the hash.
struct Rows<'a, T, F>(&'a [T], F);
impl<T, F: Fn(&T) -> Value> Serialize for Rows<'_, T, F> {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = s.serialize_seq(Some(self.0.len()))?;
        for entry in self.0 {
            seq.serialize_element(&Canonical(&(self.1)(entry)))?;
        }
        seq.end()
    }
}

struct Components<'a>(&'a State);
impl Serialize for Components<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        let mut entries: Vec<_> = self.0.components.iter().collect();
        entries.sort_unstable_by(|(a, _), (b, _)| js_order(a, b));
        let mut map = s.serialize_map(Some(entries.len()))?;
        for (key, record) in entries {
            let mut value = json!(record);
            value
                .as_object_mut()
                .expect("component")
                .swap_remove("installedAt");
            map.serialize_entry(key, &Canonical(&value))?;
        }
        map.end()
    }
}

struct Next<'a>(&'a State);
impl Serialize for Next<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        let mut names = self.0.extra.keys().map(String::as_str).collect::<Vec<_>>();
        names.push("components");
        names.sort_unstable_by(|a, b| js_order(a, b));
        let mut map = s.serialize_map(Some(names.len()))?;
        for key in names {
            if key == "components" {
                map.serialize_entry(key, &Components(self.0))?;
            } else {
                map.serialize_entry(key, &Canonical(&self.0.extra[key]))?;
            }
        }
        map.end()
    }
}

fn target(root: &Path, target: &Target) -> Value {
    let kind = if matches!(target.mutation, Mutation::Write(_)) {
        "write"
    } else {
        "check"
    };
    json!({
        "kind":kind,"resource":target.resource,"path":target.path,
        "before":{"resolved":relative(root,&target.resolved),"hash":target.before.map(hex::encode)},
        "after":target.after().map(hex::encode)
    })
}

fn scope(change: &Change) -> Value {
    let item = &change.item;
    let sources = item
        .files
        .iter()
        .map(|file| {
            let mut meta = json!({"type":file.kind});
            if let Some(path) = &file.path {
                meta["path"] = json!(path);
            }
            if let Some(target) = &file.target {
                meta["target"] = json!(target);
            }
            if let Some(url) = &file.url {
                meta["url"] = json!(url);
            }
            if let Some(content) = &file.content {
                meta["hash"] = hash(content.as_bytes()).into();
            }
            meta
        })
        .collect::<Vec<_>>();
    let files=change.files.iter().map(|file|{
        let mut meta=json!({"path":file.path,"action":file.action(),"incoming":hex::encode(file.incoming)});
        if let Some(issue)=file.issue{meta["issue"]=issue.name().into();}
        meta
    }).collect::<Vec<_>>();
    json!({"source":change.source,"item":{"name":item.name,"version":item.version,"type":item.kind,
        "description":item.description,"title":item.title,"adapter":item.origin.adapter,"origin":item.origin.source,
        "files":sources},"changed":change.changed,"detached":change.detached,"files":files})
}

struct Evidence<'a> {
    plan: &'a Prepared,
    request: &'a Request<'a>,
}

impl Serialize for Evidence<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        let plan = self.plan;
        let session = &plan.session;
        let request = self.request;
        let args = request.args;
        let root = &args.root;
        let mut options = json!({"merge":request.merge(),"overwrite":args.overwrite,"portable":args.portable,
            "registry":if request.kind == Kind::Add {request.source} else {request.registry()},"components":ordered(&request.names),"exclude":ordered(&request.exclude)});
        if args.no_install {
            options["noInstall"] = true.into();
        }
        let project = project(session);
        let mut decisions: Vec<_> = session.decisions.iter().collect();
        // Skipping an owner can ask a surviving document question again.
        // v1 sorts by ID but preserves replay order among equal IDs.
        decisions.sort_by(|a, b| a.id.cmp(&b.id));

        // Top-level keys are in canonical UTF-16 order. Dynamic object
        // keys are sorted by Canonical, Next and Components respectively.
        let mut map = s.serialize_map(Some(15))?;
        map.serialize_entry(
            "allowOutside",
            &session.config.install.allow_outside_project,
        )?;
        map.serialize_entry("command", request.kind.name())?;
        map.serialize_entry("decisions", &decisions)?;
        map.serialize_entry("execution", &Canonical(&json!(plan.execution)))?;
        map.serialize_entry("format", "regpick.operation.v1")?;
        map.serialize_entry("inputs", &Canonical(&inputs(&session.inputs, root)))?;
        map.serialize_entry("next", &Next(&plan.next))?;
        map.serialize_entry("options", &Canonical(&options))?;
        map.serialize_entry("packages", &Canonical(&json!(plan.resolution.packages)))?;
        map.serialize_entry("previous", &session.previous.hash.map(hex::encode))?;
        map.serialize_entry("project", &Canonical(&project))?;
        map.serialize_entry("saveBase", &request.save_base)?;
        map.serialize_entry("scope", &Rows(&session.changes, scope))?;
        map.serialize_entry(
            "targets",
            &Rows(&plan.targets, |t: &Target| target(root, t)),
        )?;
        map.serialize_entry("warnings", &Canonical(&json!(plan.resolution.warnings)))?;
        map.end()
    }
}

pub fn id(plan: &Prepared, request: &Request<'_>) -> regpick_policy::Digest {
    crate::hash::json_digest(&Evidence { plan, request })
}
