//! A dependency-ordered proposal, with stable indices while the caller
//! answers questions. The same verified selection always decides the final
//! scope, including after a long batch of SDK answers.
use super::change::Change;
use crate::error::{Error, Result};
use regpick_policy::scope::{ScopeRow, select_scope};
use std::collections::HashMap;

struct Proposal {
    rows: Vec<ScopeRow>,
    edges: Vec<usize>,
}

impl Proposal {
    fn new(changes: &[Change]) -> Self {
        let indices: HashMap<_, _> = changes
            .iter()
            .enumerate()
            .map(|(i, c)| ((c.source.as_str(), c.item.name.as_str()), i))
            .collect();
        let count = changes
            .iter()
            .map(|c| c.item.registry_dependencies.len())
            .sum();
        let mut edges = Vec::with_capacity(count);
        let rows = changes
            .iter()
            .map(|change| {
                edges.extend(change.item.registry_dependencies.iter().filter_map(|dep| {
                    indices
                        .get(&(change.source.as_str(), dep.as_str()))
                        .copied()
                }));
                ScopeRow {
                    end: edges.len(),
                    requested: change.root,
                    skipped: false,
                }
            })
            .collect();
        Self { rows, edges }
    }

    fn selected(&self) -> Result<Vec<bool>> {
        select_scope(&self.rows, &self.edges)
            .ok_or_else(|| Error::validation("Invalid dependency order in the proposed changes."))
    }

    fn dependencies(&self, i: usize) -> &[usize] {
        let start = if i == 0 { 0 } else { self.rows[i - 1].end };
        &self.edges[start..self.rows[i].end]
    }
}

pub(super) fn select(changes: &[Change], skipped: impl Fn(&str) -> bool) -> Result<Vec<bool>> {
    let mut proposal = Proposal::new(changes);
    for (row, change) in proposal.rows.iter_mut().zip(changes) {
        row.skipped = skipped(&change.key);
    }
    proposal.selected()
}

/// When a component is skipped its consumers become unavailable. When the
/// last consumer goes away an unrequested dependency becomes an orphan.
/// Each vertex and edge is visited O(1) times over the whole answer batch.
pub(super) struct Active {
    graph: Proposal,
    users: Vec<Vec<usize>>,
    count: Vec<usize>,
    included: Vec<bool>,
}

impl Active {
    pub fn new(changes: &[Change]) -> Result<Self> {
        Self::from_graph(Proposal::new(changes))
    }

    fn from_graph(graph: Proposal) -> Result<Self> {
        let included = graph.selected()?;
        let mut users = vec![vec![]; graph.rows.len()];
        for (i, &active) in included.iter().enumerate() {
            if active {
                for &dep in graph.dependencies(i) {
                    users[dep].push(i);
                }
            }
        }
        let count = users.iter().map(Vec::len).collect();
        Ok(Self {
            graph,
            users,
            count,
            included,
        })
    }

    pub fn contains(&self, i: usize) -> bool {
        self.included[i]
    }

    pub fn skip(&mut self, i: usize) {
        self.graph.rows[i].skipped = true;
        let mut pending = vec![i];
        while let Some(node) = pending.pop() {
            if !std::mem::take(&mut self.included[node]) {
                continue;
            }
            pending.extend_from_slice(&self.users[node]);
            for &dep in self.graph.dependencies(node) {
                self.count[dep] -= 1;
                if self.count[dep] == 0 && !self.graph.rows[dep].requested {
                    pending.push(dep);
                }
            }
        }
    }

    pub fn finish(self, changes: &mut Vec<Change>) -> Result<()> {
        let keep = self.graph.selected()?;
        if keep != self.included || changes.len() != keep.len() {
            return Err(Error::validation("Inconsistent conflict scope."));
        }
        let mut flags = keep.into_iter();
        changes.retain(|_| flags.next().expect("scope flag"));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_skips_agree_with_the_verified_scope_at_every_prefix() {
        // Every dependency-ordered graph of four vertices, every set of
        // roots, and all 24 permutations of the skip order.
        for mask in 0..64 {
            for roots in 0..16 {
                for mut order in 0..24 {
                    let mut edges = vec![];
                    let mut bit = 1;
                    let rows = (0..4)
                        .map(|i| {
                            for dep in 0..i {
                                if mask & bit != 0 {
                                    edges.push(dep);
                                }
                                bit <<= 1;
                            }
                            ScopeRow {
                                end: edges.len(),
                                requested: roots & (1 << i) != 0,
                                skipped: false,
                            }
                        })
                        .collect();
                    let mut active = Active::from_graph(Proposal { rows, edges }).unwrap();
                    let mut pending = vec![0, 1, 2, 3];
                    while !pending.is_empty() {
                        let n = pending.len();
                        let i = pending.swap_remove(order % n);
                        order /= n;
                        if active.contains(i) {
                            active.skip(i);
                        }
                        assert_eq!(active.included, active.graph.selected().unwrap());
                    }
                }
            }
        }
    }
}
