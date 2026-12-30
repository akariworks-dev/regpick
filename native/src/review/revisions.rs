//! Index only observed revisions. A retained item has no revision and
//! cannot corroborate another project. Once divergent, a key stays so.
use super::model::Revision;
use std::collections::HashMap;
use std::collections::hash_map::Entry;

enum Seen<'a> {
    One(&'a str),
    Shared(&'a str),
    Different,
}

#[derive(Default)]
pub(super) struct Index<'a> {
    entries: HashMap<&'a str, Seen<'a>>,
    pub retained: usize,
    pub shared: usize,
}

impl<'a> Index<'a> {
    pub fn add(&mut self, entries: &'a [Revision]) {
        for entry in entries {
            let Some(revision) = entry.revision.as_deref() else {
                self.retained += 1;
                continue;
            };
            match self.entries.entry(&entry.id) {
                Entry::Vacant(slot) => {
                    slot.insert(Seen::One(revision));
                }
                Entry::Occupied(mut slot) => {
                    let previous = match slot.get() {
                        Seen::Different => continue,
                        Seen::One(first) => {
                            self.shared += 1;
                            *first
                        }
                        Seen::Shared(first) => *first,
                    };
                    slot.insert(if previous == revision {
                        Seen::Shared(previous)
                    } else {
                        Seen::Different
                    });
                }
            }
        }
    }

    /// Reindexing a list of problems must leave no uncorroborated
    /// resolved entries. Retained entries have no revision to compare.
    pub fn only_problems(&self) -> bool {
        self.entries
            .values()
            .all(|entry| matches!(entry, Seen::Different))
    }

    pub fn problem(&self, entry: &Revision) -> bool {
        entry.revision.is_none()
            || matches!(self.entries.get(entry.id.as_str()), Some(Seen::Different))
    }

    pub fn different(&self) -> impl Iterator<Item = &'a str> + '_ {
        self.entries
            .iter()
            .filter_map(|(&id, seen)| matches!(seen, Seen::Different).then_some(id))
    }
}
