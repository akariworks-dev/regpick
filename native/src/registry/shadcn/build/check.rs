//! Parse modules once. Check each published root using only the providers
//! it actually installs, and group equal problems by affected roots.
use super::super::{Layout, installable, transform};
use super::Node;
use crate::graph::Graph;
use crate::imports;
use crate::packages;
use crate::paths::{protected, slashes};
use indexmap::{IndexMap, IndexSet};
use path_clean::PathClean;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub(super) struct Module {
    target: String,
    imports: IndexSet<String>,
}

impl Node {
    pub(super) fn prepare(&mut self, layout: &Layout) {
        let Some(item) = &self.item else { return };
        let name = &item.name;
        match installable(item) {
            Ok(links) => self.links = links,
            Err(e) => {
                self.problems
                    .push(json!({"component":name,"code":"unsupported_item","message":e.message}));
                return;
            }
        }
        if item
            .dependencies
            .iter()
            .chain(&item.dev_dependencies)
            .any(|s| !packages::valid(s))
        {
            self.problems.push(json!({"component":name,"code":"invalid_build","message":"Invalid package specification."}));
        }
        for file in &item.files {
            let target = transform::prepare(file, layout)
                .ok()
                .filter(|s| !s.ends_with('/'))
                .map(|s| slashes(&Path::new(&s).clean()))
                .filter(|s| s != "." && !protected(Path::new(s)));
            let Some(target) = target else {
                self.problems.push(json!({"component":name,"code":"invalid_build","message":"Invalid file or unsupported installation target.","file":file.path}));
                continue;
            };
            let mut imports = IndexSet::new();
            if imports::is_module(&target) {
                let Ok(literals) = imports::specifiers(
                    file.content.as_deref().expect("prepared inline file"),
                    &target,
                ) else {
                    self.problems.push(json!({"component":name,"code":"invalid_module","message":"Cannot parse module imports.","file":target}));
                    continue;
                };
                imports.extend(literals.into_iter().map(|lit| lit.value));
            }
            self.files.push(Module { target, imports });
        }
    }
}

#[derive(Default)]
struct Providers<'a> {
    targets: HashSet<&'a str>,
    owners: HashMap<&'a str, IndexSet<&'a str>>,
}

#[derive(Default)]
struct Installation<'a> {
    targets: HashSet<&'a str>,
    outside: HashSet<&'a str>,
}

impl<'a> Installation<'a> {
    fn collect(
        nodes: &[(&'a str, &'a Node)],
        external: &HashSet<&str>,
        mut report: impl FnMut(Value),
    ) -> Self {
        let mut scope = Self::default();
        let mut properties = HashMap::new();
        for &(name, node) in nodes {
            for var in &node.variables {
                if let Some(old) = properties.insert((&var.selector, &var.name), &var.value)
                    && old != &var.value
                {
                    report(
                        json!({"code":"build_conflict","component":name,"message":format!("Conflicting cssVars requirements for {} {}.",var.selector,var.name)}),
                    );
                }
            }
            for dep in &node.links {
                if external.contains(dep.as_str())
                    && let Some((_, short)) = dep.split_once('/')
                {
                    scope.outside.insert(short);
                }
            }
            for file in &node.files {
                if !scope.targets.insert(&file.target) {
                    report(
                        json!({"code":"build_conflict","component":name,"file":file.target,"message":"Multiple files install to the same target."}),
                    );
                }
            }
        }
        scope
    }
}

struct Reference<'a> {
    name: &'a str,
    file: &'a str,
    spec: &'a str,
}

impl Reference<'_> {
    fn local(
        &self,
        layout: &Layout,
        targets: &HashSet<&str>,
    ) -> crate::error::Result<Option<String>> {
        let rewrite = transform::rewrite_import(self.spec, layout, false, |s| {
            transform::shorthand(s, layout, targets)
        })?;
        let spec = rewrite.as_deref().unwrap_or(self.spec);
        if let Some(path) = imports::relative(self.file, spec) {
            return Ok(Some(path));
        }
        let Some(path) = spec
            .strip_prefix("@/")
            .filter(|p| matches!(p.split('/').next(), Some("components" | "lib" | "hooks")))
        else {
            return Ok(None);
        };
        let mut normalized = slashes(&Path::new("src").join(path).clean());
        if path.ends_with('/') {
            normalized.push('/');
        }
        Ok(Some(normalized))
    }

    fn check(
        &self,
        layout: &Layout,
        scope: &Installation<'_>,
        catalog: &Providers<'_>,
        external: &mut IndexSet<Value>,
    ) -> Option<Value> {
        let Self { name, file, spec } = self;
        let local = match self.local(layout, &scope.targets) {
            Ok(Some(path)) if path != "src/lib/utils" => path,
            Ok(_) => return None,
            Err(_) => {
                return Some(
                    json!({"code":"invalid_module","component":name,"file":file,"message":"Unsupported registry import."}),
                );
            }
        };
        let mut paths = imports::candidates(&local);
        if paths.iter().any(|p| scope.targets.contains(p.as_str())) {
            return None;
        }
        let basename = local
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or_default();
        let short = if imports::is_module(basename) {
            basename.rsplit_once('.').unwrap().0
        } else {
            basename
        };
        if scope.outside.contains(short) {
            external.insert(json!({"component":name,"file":file,"specifier":spec}));
            return None;
        }
        // A shorthand import may choose a different alias once its provider
        // is installed. Consult all targets only when suggesting a repair.
        if let Ok(Some(global)) = self.local(layout, &catalog.targets)
            && global != local
        {
            paths.extend(imports::candidates(&global));
        }
        let providers = paths
            .iter()
            .filter_map(|p| catalog.owners.get(p.as_str()))
            .flatten()
            .copied()
            .collect();
        Some(imports::missing(name, file, spec, &providers))
    }
}

fn describe_cycle(cycle: &[&str]) -> Value {
    let members = &cycle[..cycle.len() - 1];
    let (first, name) = members
        .iter()
        .enumerate()
        .min_by_key(|(_, name)| *name)
        .expect("cycle member");
    let path = members
        .iter()
        .cycle()
        .skip(first)
        .take(cycle.len())
        .copied()
        .collect::<Vec<_>>()
        .join(" -> ");
    json!({"code":"build_conflict","component":name,"message":format!("Cyclic registry dependency: {path}")})
}

pub(super) struct Report<'a> {
    pub included: HashSet<&'a str>,
    pub blocked: Vec<&'a str>,
    pub external: Vec<&'a str>,
    pub imports: IndexSet<Value>,
    pub issues: Vec<Value>,
}

pub(super) fn check<'a>(
    layout: &Layout,
    nodes: &'a IndexMap<String, Node>,
    scope: &str,
    selected: &HashSet<String>,
) -> Report<'a> {
    let mut catalog = Providers::default();
    for (name, node) in nodes {
        for file in &node.files {
            catalog.targets.insert(file.target.as_str());
            catalog.owners.entry(&file.target).or_default().insert(name);
        }
    }
    let graph = Graph::new(
        nodes
            .iter()
            .map(|(name, node)| (name.as_str(), node.links.as_slice())),
    );
    let mut traversal = graph.traversal();
    let roots = nodes
        .keys()
        .filter(|n| selected.is_empty() || selected.contains(*n))
        .map(String::as_str);
    let included: HashSet<_> = traversal
        .walk(roots, &HashSet::new())
        .ordered
        .into_iter()
        .collect();
    let prefix = format!("{scope}/");
    let mut external = HashSet::new();
    for name in &included {
        external.extend(
            nodes[*name]
                .links
                .iter()
                .filter(|s| !s.starts_with(&prefix))
                .map(String::as_str),
        );
    }
    let mut blocked = Vec::new();
    let mut grouped: IndexMap<Value, Vec<&str>> = IndexMap::new();
    let mut imports = IndexSet::new();
    for root in nodes
        .keys()
        .map(String::as_str)
        .filter(|n| included.contains(n))
    {
        let mut report = |issue: Value| {
            let affected = grouped.entry(issue).or_default();
            if affected.last() != Some(&root) {
                affected.push(root);
            }
            if blocked.last() != Some(&root) {
                blocked.push(root);
            }
        };
        let walk = traversal.walk([root], &external);
        let ordered = walk
            .ordered
            .into_iter()
            .map(|name| (name, &nodes[name]))
            .collect::<Vec<_>>();
        let mut incomplete = !walk.missing.is_empty() || walk.cycle.is_some();
        for (_, node) in &ordered {
            incomplete |= !node.problems.is_empty();
            for issue in &node.problems {
                report(issue.clone());
            }
        }
        for (component, dependency) in walk.missing {
            report(
                json!({"code":"invalid_build","component":component,"dependency":dependency,"message":format!("Missing registry dependency {dependency}.")}),
            );
        }
        if let Some(cycle) = walk.cycle {
            report(describe_cycle(&cycle));
        }
        if incomplete {
            continue;
        }
        let installation = Installation::collect(&ordered, &external, &mut report);
        let requirements = ordered
            .iter()
            .filter_map(|(_, n)| n.item.as_ref())
            .map(packages::Requirements::from);
        let resolution =
            packages::resolve(requirements, &packages::Declared::default(), None, None);
        for conflict in resolution.conflicts {
            report(
                json!({"code":"build_conflict","component":root,"message":format!("Conflicting package versions for {}.",conflict.package)}),
            );
        }
        for (name, node) in &ordered {
            for file in &node.files {
                for spec in &file.imports {
                    let reference = Reference {
                        name,
                        file: &file.target,
                        spec,
                    };
                    if let Some(problem) =
                        reference.check(layout, &installation, &catalog, &mut imports)
                    {
                        report(problem);
                    }
                }
            }
        }
    }
    let mut external = external.into_iter().collect::<Vec<_>>();
    external.sort_unstable();
    let issues = grouped
        .into_iter()
        .map(|(mut issue, affected)| {
            issue["affected"] = json!(affected);
            issue
        })
        .collect();
    Report {
        included,
        blocked,
        external,
        imports,
        issues,
    }
}
