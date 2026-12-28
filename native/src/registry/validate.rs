use crate::output;
mod links;
use super::{Manifest, Reader};
use crate::cli::field;
use crate::config::Config;
use crate::error::{Error, Result};
use crate::imports;
use crate::inputs::Inputs;
use crate::invocation::Invocation;
use crate::packages;
use crate::plan::destination;
use indexmap::{IndexMap, IndexSet};
use links::Import;
use serde_json::{Value, json};
use std::collections::HashSet;

fn invalid(message: impl AsRef<str>) -> Value {
    json!({"code":"invalid_target","message":message.as_ref()})
}

fn inspect_claims<T: PartialEq>(
    claims: &[(&str, &T)],
    label: &str,
    path: &str,
    key: &str,
    issues: &mut Vec<Value>,
) {
    let mut owners = HashSet::new();
    for (owner, _) in claims {
        if !owners.insert(owner) {
            issues.push(invalid(format!(
                "Duplicate {label} claim for {key} in {owner} ({path})."
            )));
        }
    }
    if claims.iter().any(|(_, v)| *v != claims[0].1) {
        let names = claims
            .iter()
            .map(|(owner, _)| *owner)
            .collect::<Vec<_>>()
            .join(", ");
        issues.push(invalid(format!("Conflicting {label} requirements for {path} {key} ({names}). Review all owners together.")));
    }
}

fn documents<'a>(manifest: &'a Manifest, issues: &mut Vec<Value>) -> IndexSet<&'a str> {
    let mut variables = IndexMap::<_, Vec<_>>::new();
    let mut properties = IndexMap::<_, Vec<_>>::new();
    for item in manifest.items.values() {
        for var in &item.css_variables {
            variables
                .entry((var.path.as_str(), &var.selector, &var.name))
                .or_default()
                .push((item.name.as_str(), &var.value));
        }
        for p in &item.json_properties {
            properties
                .entry((p.path.as_str(), p.pointer.as_str()))
                .or_default()
                .push((item.name.as_str(), &p.value));
        }
    }
    let mut pointers = IndexMap::<_, IndexSet<_>>::new();
    for ((path, key), claims) in properties {
        inspect_claims(&claims, "jsonProperties", path, key, issues);
        pointers.entry(path).or_default().insert(key);
    }
    for (path, keys) in &pointers {
        for pointer in crate::documents::model::overlaps(keys.iter().copied()) {
            issues.push(invalid(format!(
                "Overlapping jsonProperties at {path} {pointer}."
            )));
        }
    }
    let mut paths: IndexSet<_> = pointers.into_keys().collect();
    for ((path, selector, name), claims) in variables {
        paths.insert(path);
        inspect_claims(
            &claims,
            "cssVars",
            path,
            &format!("{selector} {name}"),
            issues,
        );
    }
    paths
}

pub fn validate(args: &Invocation) -> Result<Value> {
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
    if args.format.as_deref() == Some("shadcn") && !args.cache {
        if source.ends_with(".json") {
            return super::shadcn::schema::validate(args, source);
        }
        return Ok(super::shadcn::build::inspect(args, source)?.result);
    }
    if args.format.is_some() {
        return Err(Error::validation(
            "Use validate <file.json|directory> --format shadcn without --cache.",
        ));
    }
    let (config, plugins) = Config::load(&args.root, &mut Inputs::new(args.extensions))?;
    let mut reader = Reader::new(args, plugins)?;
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
    let jobs = registry.items.values().flat_map(|item| {
        item.files
            .iter()
            .enumerate()
            .map(move |(index, file)| (item, file, index))
    });
    reader.inspect_files(jobs, |item, file, index, content| {
        let dest = plan.as_ref().map(|writes| &writes[count]);
        count += 1;
        let content = match content {
            Ok(text) => text,
            Err(e) => {
                issues.push(json!({
                    "code": "unreadable_file", "component": item.name,
                    "file": file.label(index), "message": e.message
                }));
                return Ok(());
            }
        };
        let Some(dest) = dest.filter(|w| imports::is_module(&w.path)) else {
            return Ok(());
        };
        let Ok(literals) = imports::specifiers(&content, &dest.path) else {
            issues.push(json!({
                "code": "invalid_module", "component": item.name, "file": dest.path,
                "affected": [item.name], "message": "Cannot parse module imports."
            }));
            return Ok(());
        };
        let unique: IndexSet<_> = literals.into_iter().map(|literal| literal.value).collect();
        for specifier in unique {
            if let Some(target) = imports::relative(&dest.path, &specifier) {
                references.push(Import {
                    component: &item.name,
                    file: &dest.path,
                    specifier,
                    target,
                });
            }
        }
        Ok(())
    })?;
    if let Some(writes) = &plan
        && walk.cycle.is_none()
        && walk.missing.is_empty()
    {
        links::check(&registry, writes, references, &mut issues);
    }
    Ok(
        json!({"schemaVersion":1,"command":"validate","status":if issues.is_empty(){"ok"}else{"issues_found"},"source":registry.source,"componentCount":registry.items.len(),"fileCount":count,"issues":issues}),
    )
}

pub(crate) fn missing_dependency(name: &str, component: &str) -> String {
    let dep = if name.trim().is_empty() {
        json!(name).to_string()
    } else {
        field(name)
    };
    format!(
        "Missing registry dependency: {dep} (required by {})",
        field(component)
    )
}

fn describe(issue: &Value) -> String {
    let value = |k: &str| issue[k].as_str().unwrap_or_default();
    let component = value("component");
    let file = value("file");
    let message = value("message");
    match value("code") {
        "schema_violation" => format!("{} {message}", value("path")),
        "invalid_name" => format!(
            "Missing component name or title at items[{}].",
            issue["index"]
        ),
        "missing_registry_dependency" => missing_dependency(value("dependency"), component),
        "dependency_conflict" => packages::Issue::description(issue),
        "invalid_package" => format!(
            "Invalid dependency specification in {component}: {}",
            issue["spec"]
        ),
        "unreadable_file" => format!("Cannot read {file} for {component}: {message}"),
        "dependency_cycle" | "invalid_target" => message.into(),
        _ if issue["affected"].is_array() => {
            let mut out = component.to_owned();
            if !file.is_empty() {
                out.push_str(&format!(" ({file})"));
            }
            out.push_str(": ");
            if issue["specifier"].is_string() {
                out.push_str(&format!("Import {}. ", issue["specifier"]));
            }
            out.push_str(message);
            let others = issue["affected"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|s| *s != component)
                .collect::<Vec<_>>();
            if !others.is_empty() {
                out.push_str(&format!(" Also affects {}.", others.join(", ")));
            }
            out
        }
        _ => issue.to_string(),
    }
}

pub fn render_build(build: &Value, packed: bool) {
    if !build.is_object() {
        return;
    }
    let checked = build["checked"].as_u64().unwrap_or_default();
    let total = build["total"].as_u64().unwrap_or_default();
    if checked < total {
        output::line!("Selected {checked} of {total} registry items including dependencies.");
    }
    if !packed {
        let passed = checked.saturating_sub(build["blocked"].as_array().map_or(0, Vec::len) as u64);
        output::line!(
            "Standalone checks for {}: {passed} of {checked} passed in the default src/ layout.",
            field(build["registry"].as_str().unwrap_or_default())
        );
    }
    let external = build["externalDependencies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(field)
        .collect::<Vec<_>>();
    if !external.is_empty() {
        let label = if packed {
            "are not included"
        } else {
            "not checked"
        };
        output::line!("External dependencies {label}: {}", external.join(", "));
    }
    if !packed {
        for import in build["externalImports"].as_array().into_iter().flatten() {
            output::line!(
                "Check external import {} in {} in a consumer.",
                field(&import["specifier"].to_string()),
                field(import["file"].as_str().unwrap_or_default())
            );
        }
    }
    if let Some(id) = build["candidateId"].as_str() {
        output::line!("Candidate SHA-256: {id}");
    }
}

pub fn render(result: &Value) {
    let count = |key: &str, noun: &str| {
        let n = result[key].as_u64().unwrap_or_default();
        format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
    };
    output::line!(
        "Checked {} ({}, {})",
        field(result["source"].as_str().unwrap_or_default()),
        count("componentCount", "component"),
        count("fileCount", "file")
    );
    let issues = result["issues"].as_array().expect("validation issues");
    for issue in issues {
        output::line!("{}", crate::prompt::label(&describe(issue)));
    }
    if result["build"].is_object() {
        render_build(&result["build"], false);
    } else if let Some(schema) = result["schema"].as_str() {
        output::line!(
            "Checked the shadcn {schema} JSON Schema only. No includes, dependencies or install targets were resolved."
        );
        if issues.is_empty() {
            output::line!("Schema check passed.");
        }
    } else if issues.is_empty() {
        output::line!("Registry checks passed.");
    }
}
