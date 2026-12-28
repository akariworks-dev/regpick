use super::{Manifest, Reader};
use crate::cli::{Args, field};
use crate::config::Config;
use crate::error::{Error, Result};
use crate::imports;
use crate::inputs::Inputs;
use crate::packages;
use crate::plan::destination::{self, Destination};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn invalid(message: impl AsRef<str>) -> Value {
    json!({"code":"invalid_target","message":message.as_ref()})
}

fn documents<'a>(manifest: &'a Manifest, issues: &mut Vec<Value>) -> IndexSet<&'a str> {
    let mut properties = IndexMap::<_, Vec<_>>::new();
    for item in manifest.items.values() {
        for p in &item.json_properties {
            properties
                .entry((p.path.as_str(), p.pointer.as_str()))
                .or_default()
                .push((item.name.as_str(), &p.value));
        }
    }
    let mut pointers = IndexMap::<_, IndexSet<_>>::new();
    for ((path, key), claims) in properties {
        let mut owners = HashSet::new();
        for (owner, _) in &claims {
            if !owners.insert(owner) {
                issues.push(invalid(format!(
                    "Duplicate jsonProperties claim for {key} in {owner} ({path})."
                )));
            }
        }
        if claims.iter().any(|(_, v)| *v != claims[0].1) {
            let names = claims
                .iter()
                .map(|(owner, _)| *owner)
                .collect::<Vec<_>>()
                .join(", ");
            issues.push(invalid(format!("Conflicting jsonProperties requirements for {path} {key} ({names}). Review all owners together.")));
        }
        pointers.entry(path).or_default().insert(key);
    }
    for (path, keys) in &pointers {
        for pointer in crate::documents::model::overlaps(keys.iter().copied()) {
            issues.push(invalid(format!(
                "Overlapping jsonProperties at {path} {pointer}."
            )));
        }
    }
    pointers.into_keys().collect()
}

fn consumers<'a>(
    parents: &HashMap<&'a str, Vec<&'a str>>,
    roots: impl IntoIterator<Item = &'a str>,
) -> HashSet<&'a str> {
    let mut seen = HashSet::new();
    let mut queue = roots.into_iter().collect::<Vec<_>>();
    while let Some(node) = queue.pop() {
        if seen.insert(node)
            && let Some(dependents) = parents.get(node)
        {
            queue.extend(dependents.iter().copied());
        }
    }
    seen
}

struct Import<'a> {
    component: &'a str,
    file: &'a str,
    specifier: String,
    target: String,
}

/// A provider is valid only if installing the component brings it in too.
/// Reverse walks are delayed until a direct lookup has failed.
fn dependencies(
    registry: &Manifest,
    files: &[Destination<'_>],
    imports: Vec<Import<'_>>,
    issues: &mut Vec<Value>,
) {
    let owners: HashMap<_, _> = files
        .iter()
        .map(|w| (w.path.as_str(), w.item.name.as_str()))
        .collect();
    let mut parents = HashMap::<_, Vec<_>>::new();
    let mut direct = HashSet::new();
    for item in registry.items.values() {
        for dep in &item.registry_dependencies {
            parents
                .entry(dep.as_str())
                .or_default()
                .push(item.name.as_str());
            direct.insert((item.name.as_str(), dep.as_str()));
        }
    }
    for Import {
        component,
        file,
        specifier,
        target,
    } in imports
    {
        let providers: IndexSet<_> = imports::candidates(&target)
            .iter()
            .filter_map(|path| owners.get(path.as_str()).copied())
            .collect();
        if providers.contains(component)
            || (providers.is_empty() && !imports::code(&target))
            || providers.iter().any(|&p| direct.contains(&(component, p)))
        {
            continue;
        }
        let supplied = consumers(&parents, providers.iter().copied());
        if supplied.contains(component) {
            continue;
        }
        let mut affected: Vec<_> = consumers(&parents, [component])
            .into_iter()
            .filter(|name| !supplied.contains(name))
            .collect();
        affected.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut finding = imports::missing(component, file, &specifier, &providers);
        finding["affected"] = json!(affected);
        issues.push(finding);
    }
}

pub fn validate(args: &Args) -> Result<Value> {
    let [source] = args.words.as_slice() else {
        return Err(Error::validation(
            "Expected validate <registry-name-or-url>.",
        ));
    };
    if source.trim().is_empty() {
        return Err(Error::validation(
            "Expected validate <registry-name-or-url>.",
        ));
    }
    if args.value("format") == Some("shadcn") && !args.has("cache") && source.ends_with(".json") {
        return super::shadcn::schema::validate(args, source);
    }
    if args.has("format") {
        return Err(Error::validation(
            "Use validate <file.json|directory> --format shadcn without --cache.",
        ));
    }
    let config = Config::load(&args.root, &mut Inputs::default())?;
    let mut reader = Reader::new(args)?;
    let registry = reader.manifest(config.source(source))?;
    let mut issues = vec![];
    let documents = documents(&registry, &mut issues);
    for (index, item) in registry.items.values().enumerate() {
        if !item.valid_name() {
            issues.push(json!({"code":"invalid_name","index":index}));
        }
        let mut seen = HashSet::new();
        for dep in &item.registry_dependencies {
            if seen.insert(dep) && !registry.items.contains_key(dep) {
                issues.push(json!({"code":"missing_registry_dependency","component":item.name,"dependency":dep}));
            }
        }
        for spec in item.dependencies.iter().chain(&item.dev_dependencies) {
            if !packages::valid(spec) {
                issues.push(json!({"code":"invalid_package","component":item.name,"spec":spec}));
            }
        }
    }
    let walk = registry
        .graph()
        .walk(registry.items.keys().map(String::as_str), &HashSet::new());
    if let Err(e) = walk.reject_cycle() {
        issues.push(json!({"code":"dependency_cycle","message":e.message}));
    }
    let plan = destination::plan(&args.root, &config, registry.items.values(), documents)
        .map_err(|e| issues.push(invalid(e.message)))
        .ok();
    let resolution = packages::resolve(
        registry.items.values().map(packages::Requirements::from),
        &packages::Declared::default(),
        None,
        None,
    );
    issues.extend(resolution.conflicts.iter().map(packages::Issue::finding));
    let mut count = 0;
    let mut references = vec![];
    for item in registry.items.values() {
        for (index, file) in item.files.iter().enumerate() {
            let dest = plan.as_ref().map(|writes| &writes[count]);
            count += 1;
            let content = match reader.content(item, file) {
                Ok(s) => s,
                Err(e) => {
                    issues.push(json!({"code":"unreadable_file","component":item.name,"file":file.label(index),"message":e.message}));
                    continue;
                }
            };
            let Some(dest) = dest.filter(|w| imports::is_module(&w.path)) else {
                continue;
            };
            match imports::specifiers(&content,&dest.path) {
                Err(_)=>issues.push(json!({"code":"invalid_module","component":item.name,"file":dest.path,"affected":[item.name],"message":"Cannot parse module imports."})),
                Ok(literals)=>{
                    let mut seen=IndexSet::new();
                    for literal in literals {seen.insert(literal.value);}
                    for specifier in seen {
                        if let Some(target)=imports::relative(&dest.path,&specifier){
                            references.push(Import{component:&item.name,file:&dest.path,specifier,target});
                        }
                    }
                }
            }
        }
    }
    if let Some(writes) = &plan
        && walk.cycle.is_none()
        && walk.missing.is_empty()
    {
        dependencies(&registry, writes, references, &mut issues);
    }
    Ok(
        json!({"schemaVersion":1,"command":"validate","status":if issues.is_empty(){"ok"}else{"issues_found"},"source":registry.source,"componentCount":registry.items.len(),"fileCount":count,"issues":issues}),
    )
}

pub fn render(result: &Value) {
    println!(
        "Checked {} components and {} files in {}.",
        result["componentCount"],
        result["fileCount"],
        field(result["source"].as_str().unwrap_or_default())
    );
    for issue in result["issues"].as_array().expect("validation issues") {
        println!("- {}", field(&issue.to_string()));
    }
}
