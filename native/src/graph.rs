//! Stable, iterative DFS. Each node enters the stack at most once and each
//! edge is examined once, including back edges and missing dependencies.
//! Names and edge lists are borrowed from the manifest or the v5 snapshot.
use crate::error::{Error, ErrorCode, Result};
use crate::paths::source_id;
use crate::selection::unresolved;
use crate::state::{Record, State};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;

pub struct Graph<'a> {
    nodes: IndexMap<&'a str, &'a [String]>,
}

#[derive(Default, Debug)]
pub struct Walk<'a> {
    pub ordered: Vec<&'a str>,
    pub missing: Vec<(&'a str, &'a str)>,
    pub cycle: Option<Vec<&'a str>>,
}

#[derive(Clone, Copy)]
enum Visit {
    Unseen,
    Visiting(usize),
    Done,
}

/// Reuse traversal state across roots without clearing all V marks on each
/// search. A catalog of V independent items then needs O(V) total work.
pub struct Traversal<'g, 'a> {
    nodes: &'g IndexMap<&'a str, &'a [String]>,
    visited: Vec<Visit>,
    touched: Vec<usize>,
    stack: Vec<(usize, usize)>,
}

impl<'a> Graph<'a> {
    pub fn new(items: impl IntoIterator<Item = (&'a str, &'a [String])>) -> Self {
        Self {
            nodes: items.into_iter().collect(),
        }
    }

    pub fn walk(
        &self,
        roots: impl IntoIterator<Item = &'a str>,
        retained: &HashSet<&str>,
    ) -> Walk<'a> {
        self.traversal().walk(roots, retained)
    }

    pub fn traversal(&self) -> Traversal<'_, 'a> {
        Traversal {
            nodes: &self.nodes,
            visited: vec![Visit::Unseen; self.nodes.len()],
            touched: Vec::new(),
            stack: Vec::new(),
        }
    }
}

impl<'a> Traversal<'_, 'a> {
    pub fn walk(
        &mut self,
        roots: impl IntoIterator<Item = &'a str>,
        retained: &HashSet<&str>,
    ) -> Walk<'a> {
        let mut result = Walk::default();
        let visited = &mut self.visited;
        for i in self.touched.drain(..) {
            visited[i] = Visit::Unseen;
        }
        let stack = &mut self.stack;
        for root in roots {
            let Some(start) = self.nodes.get_index_of(root) else {
                continue;
            };
            if matches!(visited[start], Visit::Done) {
                continue;
            }
            visited[start] = Visit::Visiting(0);
            stack.push((start, 0usize));
            while let Some((index, cursor)) = stack.last_mut() {
                let (name, edges) = self.nodes.get_index(*index).expect("indexed graph node");
                let Some(dep) = edges.get(*cursor).map(String::as_str) else {
                    visited[*index] = Visit::Done;
                    self.touched.push(*index);
                    result.ordered.push(*name);
                    stack.pop();
                    continue;
                };
                *cursor += 1;
                if retained.contains(dep) {
                    continue;
                }
                let Some(child) = self.nodes.get_index_of(dep) else {
                    result.missing.push((*name, dep));
                    continue;
                };
                match visited[child] {
                    Visit::Done => {}
                    Visit::Visiting(offset) => {
                        result.cycle.get_or_insert_with(|| {
                            stack[offset..]
                                .iter()
                                .map(|(i, _)| {
                                    *self.nodes.get_index(*i).expect("indexed graph node").0
                                })
                                .chain([dep])
                                .collect()
                        });
                    }
                    Visit::Unseen => {
                        visited[child] = Visit::Visiting(stack.len());
                        stack.push((child, 0));
                    }
                }
            }
        }
        result
    }
}

impl<'a> Walk<'a> {
    pub fn reject_cycle(&self) -> Result<()> {
        if let Some(cycle) = &self.cycle {
            return Err(Error::new(
                ErrorCode::RegistryError,
                format!(
                    "Cyclic registry dependency detected: {}",
                    cycle.join(" -> ")
                ),
            ));
        }
        Ok(())
    }

    pub fn install_order(self, source: &str) -> Result<Vec<&'a str>> {
        self.reject_cycle()?;
        if !self.missing.is_empty() {
            let names: IndexSet<_> = self.missing.into_iter().map(|(_, dep)| dep).collect();
            let labels = names
                .into_iter()
                .map(|s| {
                    if s.trim().is_empty() {
                        json!(s).to_string()
                    } else {
                        s.into()
                    }
                })
                .collect::<Vec<_>>();
            return Err(Error::new(
                ErrorCode::RegistryError,
                format!(
                    "Missing registry dependencies in {source}: {}",
                    labels.join(", ")
                ),
            ));
        }
        Ok(self.ordered)
    }
}

#[derive(Default)]
pub struct Installed<'a> {
    pub required: Vec<&'a Record>,
    pub missing: Vec<(&'a Record, &'a str)>,
    pub cycles: Vec<(&'a str, Vec<&'a str>)>,
    unknown: HashSet<&'a str>,
}

impl<'a> Installed<'a> {
    /// Traverse the proposed mixed state as well as the incoming graph.
    /// A retained version can introduce an edge absent upstream.
    pub fn read(
        root: &Path,
        state: &'a State,
        selected: Option<&IndexSet<String>>,
    ) -> Result<Self> {
        let mut groups: IndexMap<_, IndexMap<&str, (&str, &Record)>> = IndexMap::new();
        let mut result = Self::default();
        for (key, record) in &state.components {
            if let Some(source) = &record.source {
                groups
                    .entry(source_id(root, source)?)
                    .or_default()
                    .insert(&record.name, (key, record));
            } else {
                result.unknown.insert(record.name.as_str());
            }
        }
        for records in groups.values() {
            let roots = records
                .iter()
                .filter(|(_, (k, _))| selected.is_none_or(|s| s.contains(*k)))
                .map(|(n, _)| *n);
            let graph = Graph::new(records.iter().map(|(name, (_, r))| {
                (
                    *name,
                    r.registry_dependencies.as_deref().unwrap_or_default(),
                )
            }));
            let walk = graph.walk(roots, &HashSet::new());
            if let Some(cycle) = walk.cycle {
                result
                    .cycles
                    .push((records[0].1.source.as_deref().expect("group source"), cycle));
            }
            result.missing.extend(
                walk.missing
                    .into_iter()
                    .map(|(name, dep)| (records[name].1, dep)),
            );
            result
                .required
                .extend(walk.ordered.into_iter().map(|name| records[name].1));
        }
        Ok(result)
    }

    pub fn issues(&self) -> impl Iterator<Item = Value> + '_ {
        let missing=self.missing.iter().map(|(record,dep)|json!({
            "code":"missing_registry_dependency","component":{"name":record.name,"source":record.source},"dependency":dep}));
        let cycles = self.cycles.iter().map(
            |(source, cycle)| json!({"code":"dependency_cycle","source":source,"cycle":cycle}),
        );
        missing.chain(cycles)
    }

    pub fn validate(&self) -> Result<()> {
        if let Some((source, cycle)) = self.cycles.first() {
            return Err(Error::validation(format!(
                "Cyclic registry dependency in the planned installation from {source}: {}. Review excluded or skipped components and update them together.",
                cycle.join(" -> ")
            )));
        }
        if let Some((r, dep)) = self.missing.first() {
            return Err(Error::validation(format!(
                "Missing registry dependency in the planned installation from {}: {} requires {}.",
                r.source.as_deref().unwrap_or_default(),
                r.name,
                json!(dep)
            )));
        }
        unresolved(
            self.required
                .iter()
                .map(|r| r.name.as_str())
                .filter(|n| self.unknown.contains(n)),
        )?;
        let missing: Vec<_> = self
            .required
            .iter()
            .filter(|r| r.registry_dependencies.is_none())
            .map(|r| json!({"name":r.name,"source":r.source}))
            .collect();
        if !missing.is_empty() {
            let names = missing
                .iter()
                .map(|o| o["name"].to_string())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(Error::validation(format!("Cannot verify registry dependencies for {names}. Review regpick update --diff for these components, update them and retry the original plan."))
                .details(json!({"unverifiedComponents":missing})));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_a_deep_chain_without_recursing() {
        let names = (0..50_000).map(|i| i.to_string()).collect::<Vec<_>>();
        let graph = Graph::new(
            names
                .iter()
                .enumerate()
                .map(|(i, name)| (name.as_str(), &names[i + 1..(i + 2).min(names.len())])),
        );
        let walk = graph.walk(["0"], &HashSet::new());
        assert_eq!(walk.ordered.len(), names.len());
        assert_eq!(walk.ordered.first(), Some(&"49999"));
        assert!(walk.cycle.is_none());
    }

    #[test]
    fn cycles_and_missing_edges_are_scoped_to_roots() {
        let deps = ["b".into(), "missing".into(), "a".into()];
        let graph = Graph::new([("a", &deps[..2]), ("b", &deps[2..]), ("ok", &[])]);
        let walk = graph.walk(["a", "ok"], &HashSet::new());
        assert_eq!(walk.missing, [("a", "missing")]);
        assert_eq!(walk.cycle, Some(vec!["a", "b", "a"]));
        assert_eq!(walk.ordered, ["b", "a", "ok"]);
        let retained = HashSet::from(["b", "missing"]);
        assert_eq!(
            graph.walk(["a"], &retained).install_order("lib").unwrap(),
            ["a"]
        );
    }
}
