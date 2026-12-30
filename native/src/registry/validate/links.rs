//! A component may import a file when at least one of its providers is
//! installed with it. Group unresolved imports by provider list so a common
//! transitive dependency incurs a single graph walk. Keep one closure at a
//! time, never an all-pairs reachability matrix.
use super::Manifest;
use crate::imports;
use crate::plan::destination::Destination;
use indexmap::IndexSet;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) struct Import<'a> {
    pub component: &'a str,
    pub file: &'a str,
    pub specifier: String,
    pub target: String,
}

#[derive(Default)]
struct Consumers<'a>(HashMap<&'a str, HashSet<&'a str>>);

impl<'a> Consumers<'a> {
    fn direct(&self, component: &str, provider: &str) -> bool {
        component == provider
            || self
                .0
                .get(provider)
                .is_some_and(|users| users.contains(component))
    }

    /// The excluded set is closed under the reverse edges. Once a provider
    /// satisfies a consumer, it also satisfies every user of that consumer.
    /// Mark vertices on insertion so the queue uses O(V) space even in a DAG
    /// with many paths to each vertex.
    fn walk(
        &self,
        roots: impl IntoIterator<Item = &'a str>,
        exclude: &HashSet<&str>,
        mut done: impl FnMut(&'a str) -> bool,
    ) -> HashSet<&'a str> {
        let mut seen = HashSet::new();
        let mut queue = Vec::new();
        for root in roots {
            if !exclude.contains(root) && seen.insert(root) {
                queue.push(root);
            }
        }
        let mut cursor = 0;
        while let Some(&node) = queue.get(cursor) {
            cursor += 1;
            if done(node) {
                break;
            }
            if let Some(users) = self.0.get(node) {
                for &user in users {
                    if !exclude.contains(user) && seen.insert(user) {
                        queue.push(user);
                    }
                }
            }
        }
        seen
    }
}

pub(super) fn check<'a>(
    registry: &'a Manifest,
    files: &[Destination<'a>],
    imports: Vec<Import<'a>>,
    issues: &mut Vec<Value>,
) {
    if imports.is_empty() {
        return;
    }
    let owners: HashMap<_, _> = files
        .iter()
        .map(|w| (w.path.as_str(), w.item.name.as_str()))
        .collect();
    let mut consumers = Consumers::default();
    for item in registry.items.values() {
        for dep in &item.registry_dependencies {
            consumers.0.entry(dep).or_default().insert(&item.name);
        }
    }

    let mut groups = HashMap::<Vec<&str>, Vec<_>>::new();
    let mut findings = Vec::new();
    for import in imports {
        // The resolver emits a fixed, small list of extensions. Keep first
        // occurrence order for ambiguity diagnostics and skip direct links.
        let mut providers = Vec::new();
        for path in imports::candidates(&import.target) {
            if let Some(&name) = owners.get(path.as_str())
                && !providers.contains(&name)
            {
                providers.push(name);
            }
        }
        if (providers.is_empty() && !imports::code(&import.target))
            || providers
                .iter()
                .any(|p| consumers.direct(import.component, p))
        {
            continue;
        }
        groups
            .entry(providers)
            .or_default()
            .push((findings.len(), import));
        findings.push(None);
    }

    for (providers, queries) in groups {
        let mut wanted: HashSet<_> = queries.iter().map(|(_, i)| i.component).collect();
        let supplied = consumers.walk(providers.iter().copied(), &HashSet::new(), |user| {
            wanted.remove(user);
            wanted.is_empty()
        });
        // On early exit every query succeeded. Otherwise the supplied set
        // is complete and can prune each diagnostic's reverse walk.
        if wanted.is_empty() {
            continue;
        }
        let providers: IndexSet<_> = providers.into_iter().collect();
        for (index, import) in queries {
            if supplied.contains(import.component) {
                continue;
            }
            let mut affected: Vec<_> = consumers
                .walk([import.component], &supplied, |_| false)
                .into_iter()
                .collect();
            affected.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let mut finding =
                imports::missing(import.component, import.file, &import.specifier, &providers);
            finding["affected"] = json!(affected);
            findings[index] = Some(finding);
        }
    }
    // Preserve the original file and import order across independent groups.
    issues.extend(findings.into_iter().flatten());
}
