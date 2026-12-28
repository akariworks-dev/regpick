//! Resolve one physical destination for each logical path. Claims are keyed
//! by destination so two aliases can never produce independent write plans.
use crate::error::{Error, Result};
use crate::paths::{Location, locate, resolve};
use crate::state::State;
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Inspect,
    Remove,
    Install,
}

#[derive(PartialEq, Eq, Debug)]
pub struct Layout {
    pub locations: IndexMap<String, Location>,
    owners: HashMap<PathBuf, (String, String)>,
}

impl Layout {
    pub fn read(root: &Path, state: &State, access: Access) -> Result<Self> {
        let mut layout = Self {
            locations: IndexMap::new(),
            owners: HashMap::new(),
        };
        for (owner, record) in &state.components {
            for file in &record.files {
                let name = &file.path;
                let location = match access {
                    Access::Remove => resolve(root, name)?,
                    Access::Inspect | Access::Install => locate(root, name)?,
                };
                if let Some((prior, alias)) = layout.owners.get(&location.resolved) {
                    if prior != owner {
                        return Err(Error::validation(format!(
                            "Multiple registry files target the same path: {name} is already owned by {prior} (requested by {owner})."
                        )));
                    }
                    if name != alias {
                        return Err(Error::validation(format!(
                            "Multiple resource paths target the same file: {alias} and {name}."
                        )));
                    }
                    return Err(Error::validation(format!(
                        "Multiple registry files target the same path: {name}"
                    )));
                }
                layout
                    .owners
                    .insert(location.resolved.clone(), (owner.clone(), name.clone()));
                layout.locations.insert(name.clone(), location);
            }
        }
        Ok(layout)
    }

    pub fn owner(&self, path: &Path) -> Option<&str> {
        self.owners.get(path).map(|(owner, _)| owner.as_str())
    }

    pub fn parent(&self, path: &Path) -> Option<&str> {
        path.ancestors()
            .skip(1)
            .find_map(|dir| self.owners.get(dir).map(|p| p.1.as_str()))
    }

    // Only the resulting layout has to be free of file/directory collisions.
    // Avoid rewalking common ancestors for sibling files.
    pub fn check_next(&self, next: &State) -> Result<()> {
        let files = next
            .components
            .values()
            .flat_map(|r| &r.files)
            .map(|file| self.locations[&file.path].resolved.as_path());
        check_directories(files)
    }

    pub fn check_transfer(&self, previous: &Self) -> Result<()> {
        for (path, (owner, name)) in &self.owners {
            if let Some((prior, old)) = previous.owners.get(path) {
                if prior != owner {
                    return Err(Error::validation(format!(
                        "Multiple registry files target the same path: {name} is already owned by {prior} (requested by {owner})."
                    )));
                }
                if old != name {
                    return Err(Error::validation(format!(
                        "Multiple resource paths target the same file: {old} and {name}."
                    )));
                }
            }
        }
        Ok(())
    }
}

pub fn check_directories<'a>(paths: impl IntoIterator<Item = &'a Path>) -> Result<()> {
    let files: indexmap::IndexSet<_> = paths.into_iter().collect();
    let mut visited = HashSet::new();
    for file in &files {
        for parent in file.ancestors().skip(1) {
            if !visited.insert(parent) {
                break;
            }
            if files.contains(parent) {
                return Err(Error::validation(format!(
                    "A file is also required as a directory: {}",
                    parent.display()
                )));
            }
        }
    }
    Ok(())
}
