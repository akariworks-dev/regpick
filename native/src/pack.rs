//! Pack one directory deterministically. Keep source bytes and the Oxc
//! arena for one file at a time. Only the manifest and import graph survive.
use crate::atomic;
use crate::error::{Error, Result};
use crate::graph::Graph;
use crate::imports;
use crate::invocation::Invocation;
use crate::paths::{self, protected, resolve, slashes};
use crate::registry::{File, Item, Origin};
use crate::transaction;
use indexmap::{IndexMap, IndexSet};
use path_clean::PathClean;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

fn builtin(s: &str) -> bool {
    // Node's bare module names. Prefix-only modules are covered by the
    // scheme check, so "test" and "sqlite" remain ordinary packages.
    matches!(
        s,
        "_http_agent"
            | "_http_client"
            | "_http_common"
            | "_http_incoming"
            | "_http_outgoing"
            | "_http_server"
            | "_stream_duplex"
            | "_stream_passthrough"
            | "_stream_readable"
            | "_stream_transform"
            | "_stream_wrap"
            | "_stream_writable"
            | "_tls_common"
            | "_tls_wrap"
            | "assert"
            | "assert/strict"
            | "async_hooks"
            | "buffer"
            | "child_process"
            | "cluster"
            | "console"
            | "constants"
            | "crypto"
            | "dgram"
            | "diagnostics_channel"
            | "dns"
            | "dns/promises"
            | "domain"
            | "events"
            | "fs"
            | "fs/promises"
            | "http"
            | "http2"
            | "https"
            | "inspector"
            | "inspector/promises"
            | "module"
            | "net"
            | "os"
            | "path"
            | "path/posix"
            | "path/win32"
            | "perf_hooks"
            | "process"
            | "punycode"
            | "querystring"
            | "readline"
            | "readline/promises"
            | "repl"
            | "stream"
            | "stream/consumers"
            | "stream/promises"
            | "stream/web"
            | "string_decoder"
            | "sys"
            | "timers"
            | "timers/promises"
            | "tls"
            | "trace_events"
            | "tty"
            | "url"
            | "util"
            | "util/types"
            | "v8"
            | "vm"
            | "wasi"
            | "worker_threads"
            | "zlib"
    )
}

fn external(s: &str) -> Option<&str> {
    if s.is_empty()
        || builtin(s)
        || s.starts_with(['.', '/', '~', '#'])
        || s.starts_with("@/")
        || s.starts_with("@\\")
        || s.split_once(':').is_some_and(|(scheme, _)| {
            scheme.starts_with(|c: char| c.is_ascii_alphabetic())
                && scheme
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_+.-".contains(&c))
        })
    {
        return None;
    }
    let Some((scope, rest)) = s.split_once('/') else {
        return Some(s);
    };
    if !scope.starts_with('@') || rest.is_empty() || rest.starts_with('/') {
        return Some(scope);
    }
    Some(&s[..scope.len() + 1 + rest.split('/').next()?.len()])
}

fn item(
    file: &str,
    name: &str,
    text: &str,
    path: String,
    siblings: &IndexMap<String, String>,
) -> Result<Item> {
    let mut local = IndexSet::new();
    let mut packages = IndexSet::new();
    for spec in imports::specifiers(text, file)? {
        let value = &spec.value;
        if let Some(package) = external(value) {
            packages.insert(package.to_owned());
        }
        let Some(target) = imports::relative(file, value) else {
            continue;
        };
        let candidates = imports::candidates(&target);
        let mut providers = candidates.iter().filter_map(|f| siblings.get(f));
        let Some(provider) = providers.next() else {
            if !imports::code(&target) {
                continue;
            }
            return Err(Error::validation(format!(
                "No packed file provides {value}. Include its source in the packed directory."
            )));
        };
        if providers.next().is_some() {
            return Err(Error::validation(format!("Ambiguous local import {value}")));
        }
        if provider != name {
            local.insert(provider.clone());
        }
    }
    let kind = String::from("registry:component");
    Ok(Item {
        name: name.to_owned(),
        title: name.to_owned(),
        description: "Packed component".into(),
        version: None,
        kind: kind.clone(),
        dependencies: packages.into_iter().collect(),
        dev_dependencies: vec![],
        registry_dependencies: local.into_iter().collect(),
        files: vec![File {
            path: Some(path),
            kind,
            target: None,
            content: None,
            url: None,
            directive: None,
        }],
        json_properties: vec![],
        css_variables: vec![],
        shadcn_imports: None,
        resources: vec![],
        resource_origins: vec![],
        origin: Origin::default(),
        unsupported: vec![],
        missing_name: false,
    })
}

#[derive(Serialize)]
struct Registry {
    name: &'static str,
    description: &'static str,
    items: Vec<Item>,
}

fn native(dir: &Path, output_dir: &Path) -> Result<(usize, Vec<u8>)> {
    if !dir.is_dir() {
        return Err(Error::validation(format!(
            "Expected a source directory: {}",
            dir.display()
        )));
    }
    let mut siblings = IndexMap::new();
    let mut names = HashSet::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let file = entry
            .file_name()
            .into_string()
            .map_err(|_| Error::validation("Expected UTF-8 filenames."))?;
        let Some(name) = file
            .strip_suffix(".ts")
            .or_else(|| file.strip_suffix(".tsx"))
        else {
            continue;
        };
        if !entry.file_type()?.is_file() {
            continue;
        }
        if !names.insert(name.to_owned()) {
            return Err(Error::validation(format!(
                "Multiple source files share the component name \"{name}\"."
            )));
        }
        let name = name.to_owned();
        siblings.insert(file, name);
    }
    if siblings.is_empty() {
        return Err(Error::validation("No .ts or .tsx files found to pack."));
    }
    siblings.sort_unstable_by(|a, _, b, _| a.encode_utf16().cmp(b.encode_utf16()));
    let mut items = Vec::with_capacity(siblings.len());
    for (file, name) in &siblings {
        let path = dir.join(file);
        let bytes = paths::read_regular(&path)?
            .ok_or_else(|| Error::file(format!("Missing source file: {}", path.display())))?;
        let text = std::str::from_utf8(&bytes).map_err(|_| {
            Error::validation(format!("Expected valid UTF-8 text in {}.", path.display()))
        })?;
        let relative = pathdiff::diff_paths(&path, output_dir)
            .ok_or_else(|| Error::validation("Use the same volume for the source and output."))?;
        items.push(
            item(file, name, text, slashes(&relative), &siblings).map_err(|e| {
                Error::validation(format!(
                    "Cannot read imports in {}: Error: {}",
                    path.display(),
                    e.message
                ))
            })?,
        );
    }
    let graph = Graph::new(
        items
            .iter()
            .map(|i| (i.name.as_str(), i.registry_dependencies.as_slice())),
    );
    graph
        .walk(items.iter().map(|i| i.name.as_str()), &HashSet::new())
        .reject_cycle()
        .map_err(|e| Error::validation(e.message))?;
    let count = items.len();
    let content = serde_json::to_vec_pretty(&Registry {
        name: "Packed Registry",
        description: "Auto-generated registry",
        items,
    })
    .expect("serializable manifest");
    Ok((count, content))
}

fn reserved(root: &Path, output: &Path) -> bool {
    let path = slashes(output).to_ascii_lowercase();
    let name = path.rsplit('/').next().unwrap_or_default();
    let stem = name.strip_suffix(".json").unwrap_or(name);
    path.split('/').any(|p| p == ".git")
        || path.contains("/.regpick/bases/")
        || protected(Path::new(name))
        || output.strip_prefix(root).is_ok_and(protected)
        || matches!(
            stem,
            "package"
                | "package-lock"
                | "npm-shrinkwrap"
                | "components"
                | "regpick"
                | "regpick.config"
                | "tsconfig"
                | "jsconfig"
        )
        || stem.starts_with("tsconfig.")
        || stem.starts_with("jsconfig.")
}

pub fn pack(args: &Invocation) -> Result<Value> {
    if !(1..=2).contains(&args.words.len()) || args.words.iter().any(|s| s.trim().is_empty()) {
        return Err(Error::validation(
            "Expected pack <directory> [manifest.json].",
        ));
    }
    transaction::Pending::Reject.write(args, |lock| publish(args, lock))
}

fn publish(args: &Invocation, lock: &crate::lock::ProjectLock) -> Result<Value> {
    let root = &args.root;
    let source = root.join(&args.words[0]).clean();
    let output = match args.words.get(1) {
        Some(name) => root.join(name).clean(),
        None if args.format.is_some() => root.join("release.json"),
        None => source.join("registry.json"),
    };
    let name = output.to_string_lossy();
    let dest = resolve(root, &name)?;
    if !name.ends_with(".json") || reserved(root, &output) || reserved(root, &dest.resolved) {
        return Err(Error::validation(
            "Choose a separate .json file outside project state and configuration.",
        ));
    }
    if dest.special || dest.blocked_by.is_some() {
        return Err(Error::validation("Choose a regular .json output file."));
    }
    let before = dest.hash()?;
    if before.is_some() && !args.force {
        return Err(Error::validation(format!(
            "Manifest already exists: {name}. Use --force to replace it."
        )));
    }
    let (count, bytes, build) = match args.format.as_deref() {
        None => {
            let (count, bytes) = native(&source, output.parent().expect("manifest directory"))?;
            (count, bytes, Value::Null)
        }
        Some("shadcn") => crate::registry::shadcn::build::inspect(args, &args.words[0])?
            .manifest(&dest.resolved)?,
        _ => {
            return Err(Error::validation(
                "Use pack <directory> [release.json] --format shadcn.",
            ));
        }
    };
    let verify = || {
        lock.idle()?;
        if resolve(root, &name)? != dest {
            return Err(Error::validation(
                "Manifest path changed while packing. Retry the command.",
            ));
        }
        Ok(())
    };
    verify()?;
    let parent = dest.resolved.parent().expect("manifest directory");
    let existing = parent
        .ancestors()
        .find(|p| p.exists())
        .ok_or_else(|| Error::file("Missing output directory."))?;
    atomic::ensure_dirs(existing, parent, false)?;
    atomic::publish(&dest.resolved, &bytes, before, None, verify)?;
    let label = if count == 1 { "item" } else { "items" };
    Ok(json!({"message":format!("Packed {count} {label} to {name}"),"build":build}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn each_published_example_provides_its_own_direct_imports() {
        use crate::{Network, Project, Query};
        for data in [
            include_str!("../../examples/simple-utils-registry/registry.json"),
            include_str!("../../examples/complex-ui-registry/registry.json"),
            include_str!("../../website/src/data/demo.json"),
        ] {
            let root = tempfile::tempdir().unwrap();
            fs::write(root.path().join("lib.json"), data).unwrap();
            let registry: Value = serde_json::from_str(data).unwrap();
            let project = Project::open(root.path(), Network::Offline).unwrap();
            for entry in registry["items"].as_array().unwrap() {
                let name = entry["name"].as_str().unwrap();
                // Another root in a combined install could hide missing packages.
                let plan = project
                    .query(Query::Add {
                        registry: "lib.json".into(),
                        components: vec![name.into()],
                        portable: false,
                        overwrite: false,
                        diff: false,
                        typecheck: None,
                    })
                    .unwrap();
                let packages = &plan["packages"];
                let dependencies = packages["dependencies"].as_array().unwrap();
                let dev = packages["devDependencies"].as_array().unwrap();
                for file in entry["files"].as_array().unwrap() {
                    let text = file["content"].as_str().unwrap();
                    let path = file["path"].as_str().unwrap_or("example.tsx");
                    for import in imports::specifiers(text, path).unwrap() {
                        if let Some(dep) = external(&import.value) {
                            assert!(
                                dependencies.iter().any(|value| value == dep),
                                "{name} needs {dep}"
                            );
                            if dep == "react" {
                                assert!(
                                    dev.iter().any(|value| value == "@types/react"),
                                    "{name} needs React types"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn only_external_packages() {
        for spec in [
            "path",
            "node:test",
            "fs/promises",
            "/app",
            "../x",
            "@/ui",
            "~/lib",
            "#alias",
            "data:text/plain,x",
            "https://example.test/a",
        ] {
            assert_eq!(external(spec), None, "{spec}");
        }
        for (spec, name) in [
            ("@a/b/c", "@a/b"),
            ("test", "test"),
            ("other/x", "other"),
            ("path-browserify", "path-browserify"),
        ] {
            assert_eq!(external(spec), Some(name));
        }
    }
}
