//! Canonical evidence shared with the npm v1 preview protocol. All paths
//! are checkout-relative. The freshly generated timestamp is deliberately
//! omitted, while the entire previous lockfile remains bound by its digest.
use super::installation::Prepared;
use super::request::Request;
use crate::hash::hash;
use crate::inputs::Inputs;
use crate::paths::slashes;
use crate::transaction::Mutation;
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::path::Path;

fn relative(root: &Path, file: &Path) -> String {
    slashes(&pathdiff::diff_paths(file, root).unwrap_or_else(|| file.into()))
}

fn inputs(snapshot: &Inputs, root: &Path) -> Value {
    let mut files = Map::new();
    for (name, file) in &snapshot.files {
        files.insert(
            relative(root, name),
            json!({"resolved":relative(root,&file.resolved),"hash":hex::encode(file.hash)}),
        );
    }
    let mut locations = Map::new();
    for (name, loc) in &snapshot.locations {
        locations.insert(relative(root,name),json!({"resolved":relative(root,&loc.resolved),"exists":loc.exists,"regular":loc.regular}));
    }
    let mut probes = Map::new();
    for (name, exists) in &snapshot.probes {
        probes.insert(relative(root, name), json!(exists));
    }
    let mut evidence = json!({"locations":locations,"probes":probes,"modules":[]});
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
    evidence["files"] = Value::Object(files);
    evidence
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
struct Canonical<'a>(&'a Value);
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

pub fn id(plan: &Prepared, request: &Request<'_>) -> String {
    let session = &plan.session;
    let args = request.args;
    let root = &args.root;
    let mut next = json!(plan.next);
    next.as_object_mut().unwrap().swap_remove("lockfileVersion");
    for record in next["components"].as_object_mut().unwrap().values_mut() {
        record.as_object_mut().unwrap().swap_remove("installedAt");
    }
    let targets = plan
        .targets
        .iter()
        .map(|target| {
            let kind = if matches!(target.mutation, Mutation::Write(_)) {
                "write"
            } else {
                "check"
            };
            json!({"kind":kind,"resource":target.resource,"path":target.path,"before":{
            "resolved":relative(root,&target.resolved),"hash":target.before.map(hex::encode)},
            "after":target.after().map(hex::encode)})
        })
        .collect::<Vec<_>>();
    let scope=session.changes.iter().map(|change|{
        let item=&change.item;
        let sources=item.files.iter().map(|file|{
            let mut meta=json!({"type":file.kind});
            if let Some(path)=&file.path {meta["path"]=json!(path);}
            if let Some(target)=&file.target {meta["target"]=json!(target);}
            if let Some(url)=&file.url {meta["url"]=json!(url);}
            if let Some(content)=&file.content {meta["hash"]=hash(content.as_bytes()).into();}
            meta
        }).collect::<Vec<_>>();
        let files=change.files.iter().map(|file|{
            let mut meta=json!({"path":file.path,"action":file.action(),"incoming":hex::encode(file.incoming)});
            if let Some(issue)=file.issue{meta["issue"]=issue.name().into();}
            meta
        }).collect::<Vec<_>>();
        json!({"source":change.source,"item":{"name":item.name,"version":item.version,"type":item.kind,
            "description":item.description,"title":item.title,"adapter":item.origin.adapter,"origin":item.origin.source,
            "files":sources},"changed":change.changed,"detached":change.detached,"files":files})
    }).collect::<Vec<_>>();
    let mut options = json!({"merge":args.has("merge"),"overwrite":args.has("overwrite"),"portable":args.has("portable"),
        "registry":request.registry(),"components":ordered(&request.names),"exclude":ordered(&request.exclude)});
    if args.has("no-install") {
        options["noInstall"] = true.into();
    }
    let mut project = json!(session.config);
    project.as_object_mut().unwrap().swap_remove("$schema");
    let mut decisions = session.decisions.clone();
    decisions.sort_unstable_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let evidence = json!({"format":"regpick.operation.v1","command":request.kind.name(),
        "previous":session.previous.hash.map(hex::encode),"next":next,"inputs":inputs(&session.inputs,root),
        "targets":targets,"execution":plan.execution,"saveBase":request.save_base,"allowOutside":session.config.install.allow_outside_project,
        "decisions":decisions,"options":options,"project":project,"scope":scope,
        "packages":plan.resolution.packages,"warnings":plan.resolution.warnings});
    crate::hash::json(&Canonical(&evidence))
}
