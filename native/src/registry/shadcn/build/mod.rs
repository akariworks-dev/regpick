//! Inspect a complete local shadcn build. Validation and publication share
//! one loader, graph, set of diagnostics and byte-for-byte candidate encoding.
mod check;
mod read;

use super::{Item, Layout, Variables};
use crate::documents::model::Variable;
use crate::error::{Error, Result};
use crate::hash;
use crate::invocation::Invocation;
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Default)]
struct Node {
    item: Option<Item>,
    tokens: Variables,
    variables: Vec<Variable>,
    links: Vec<String>,
    problems: Vec<Value>,
    files: Vec<check::Module>,
}

// Field order is part of the artifact hash. Keep the author's dependency
// spellings, and serialize only inputs used by the installer. Borrow large
// file contents directly instead of duplicating them in a JSON value.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate<'a> {
    regpick_registry: &'a str,
    items: Vec<Published<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Published<'a> {
    name: &'a str,
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<&'a str>,
    title: &'a str,
    description: &'a str,
    dependencies: &'a [String],
    dev_dependencies: &'a [String],
    registry_dependencies: &'a [String],
    #[serde(skip_serializing_if = "Variables::is_empty")]
    css_vars: &'a Variables,
    files: Vec<Inline<'a>>,
}

#[derive(Serialize)]
struct Inline<'a> {
    path: &'a str,
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<&'a str>,
    content: &'a str,
}

impl<'a> Published<'a> {
    fn from_node(node: &'a Node) -> Self {
        let item = node.item.as_ref().expect("checked item");
        Self {
            name: item.name.split_once('/').expect("qualified item").1,
            kind: &item.kind,
            version: item.version.as_deref(),
            title: &item.title,
            description: &item.description,
            dependencies: &item.dependencies,
            dev_dependencies: &item.dev_dependencies,
            registry_dependencies: &item.registry_dependencies,
            css_vars: &node.tokens,
            files: item
                .files
                .iter()
                .map(|f| Inline {
                    path: f.path.as_deref().expect("checked path"),
                    kind: &f.kind,
                    target: f.target.as_deref(),
                    content: f.content.as_deref().expect("checked content"),
                })
                .collect(),
        }
    }
}

impl Candidate<'_> {
    fn write(&self, mut writer: impl Write) {
        serde_json::to_writer_pretty(&mut writer, self).expect("serializable publication");
        writer.write_all(b"\n").expect("memory writer");
    }
}

pub struct Publication {
    pub result: Value,
    dir: PathBuf,
    reserved: HashSet<String>,
    bytes: Option<Vec<u8>>,
}

impl Publication {
    pub fn manifest(mut self, output: &Path) -> Result<(usize, Vec<u8>, Value)> {
        let Some(bytes) = self.bytes else {
            let issue = &self.result["issues"][0];
            return Err(Error::validation(format!(
                "{}: {} Run validate on the build directory with --format shadcn for details.",
                issue["component"].as_str().unwrap_or_default(),
                issue["message"].as_str().unwrap_or_default()
            )));
        };
        if output.parent() == Some(&self.dir)
            && output
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|stem| self.reserved.contains(&stem.to_ascii_lowercase()))
        {
            return Err(Error::validation(
                "Choose a separate .json candidate outside the build inputs.",
            ));
        }
        let count = self.result["componentCount"]
            .as_u64()
            .expect("checked count") as usize;
        Ok((count, bytes, self.result["build"].take()))
    }
}

pub fn inspect(args: &Invocation, source: &str) -> Result<Publication> {
    let read::Catalog {
        dir,
        scope,
        entries,
        selected,
        reserved,
    } = read::catalog(args, source)?;
    let layout = Layout::publication();
    let mut nodes = IndexMap::with_capacity(entries.len());
    for (name, entry) in entries {
        let mut node = Node::default();
        match read::item(&dir, &name, &entry) {
            Ok((item, tokens)) => {
                node.item = Some(item);
                node.variables = tokens.bind("");
                node.tokens = tokens;
                node.prepare(&layout);
            }
            Err(problem) => node
                .problems
                .push(json!({"component":name,"code":"invalid_build","message":problem})),
        }
        nodes.insert(name, node);
    }
    let report = check::check(&layout, &nodes, &scope, &selected);
    let mut build = json!({"registry":scope,"total":nodes.len(),"checked":report.included.len(),"blocked":report.blocked,"externalDependencies":report.external,"externalImports":report.imports});
    let included = nodes
        .iter()
        .filter(|(name, _)| report.included.contains(name.as_str()))
        .map(|(_, node)| node);
    let file_count: usize = included
        .clone()
        .filter_map(|n| n.item.as_ref())
        .map(|i| i.files.len())
        .sum();
    let bytes = if report.issues.is_empty() {
        let candidate = Candidate {
            regpick_registry: &scope,
            items: included.map(Published::from_node).collect(),
        };
        if args.command == crate::invocation::Command::Pack {
            let mut content = Vec::new();
            candidate.write(&mut content);
            build["candidateId"] = hash::hash(&content).into();
            Some(content)
        } else {
            // Validation needs the identity of the artifact but never its bytes.
            let mut digest = Sha256::new();
            candidate.write(hash::HashSink(&mut digest));
            build["candidateId"] = hex::encode(digest.finalize()).into();
            None
        }
    } else {
        None
    };
    let result = json!({"schemaVersion":1,"command":"validate","format":"shadcn","source":source,"status":if report.issues.is_empty(){"ok"}else{"issues_found"},"componentCount":report.included.len(),"fileCount":file_count,"build":build,"issues":report.issues});
    Ok(Publication {
        result,
        dir,
        reserved,
        bytes,
    })
}
