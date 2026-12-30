//! Resolve one physical destination for each logical path. Claims are keyed
//! by destination so two aliases can never produce independent write plans.
use crate::config::Config;
use crate::error::{Error, Result};
use crate::inputs::Inputs;
use crate::paths::{Location, locate, locate_with, resolve};
use crate::state::State;
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy)]
pub enum Access {
    Inspect(crate::extensions::Extensions),
    Remove,
    Install { allow_outside: bool },
}

#[derive(PartialEq, Eq, Debug)]
pub struct Layout {
    pub locations: IndexMap<String, Location>,
    owners: HashMap<PathBuf, (String, String)>,
    documents: HashMap<PathBuf, (String, &'static str)>,
}

impl Layout {
    pub fn read(root: &Path, state: &State, access: Access) -> Result<Self> {
        let mut permission = match access {
            Access::Inspect(_) | Access::Remove => None,
            Access::Install { allow_outside } => Some(allow_outside),
        };
        let mut permit = || {
            if let Some(allow) = permission {
                return Ok(allow);
            }
            let Access::Inspect(extensions) = access else {
                return Err(Error::validation("Expected explicit target access."));
            };
            let allow = Config::settings_only(root, &mut Inputs::new(extensions))?
                .install
                .allow_outside_project;
            permission = Some(allow);
            Ok(allow)
        };
        let mut layout = Self {
            locations: IndexMap::new(),
            owners: HashMap::new(),
            documents: HashMap::new(),
        };
        for (owner, record) in &state.components {
            for file in &record.files {
                let name = &file.path;
                let location = match access {
                    Access::Remove => resolve(root, name)?,
                    Access::Inspect(_) | Access::Install { .. } => {
                        locate_with(root, name, &mut permit)?
                    }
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
        for record in state.components.values() {
            let paths = record
                .variables()
                .iter()
                .map(|v| (&v.claim.path, "cssVars"))
                .chain(
                    record
                        .properties()
                        .iter()
                        .map(|p| (&p.claim.path, "jsonProperties")),
                );
            for (name, label) in paths {
                if layout.locations.contains_key(name)
                    && !layout.owners.contains_key(&layout.locations[name].resolved)
                {
                    continue;
                }
                let loc = locate(root, name)?;
                layout.check_document(&loc.resolved, name, label)?;
                layout
                    .documents
                    .insert(loc.resolved.clone(), (name.clone(), label));
                layout.locations.insert(name.clone(), loc);
            }
        }
        Ok(layout)
    }

    fn check_document(&self, path: &Path, name: &str, label: &str) -> Result<()> {
        if let Some(owner) = self.owner(path) {
            return Err(Error::validation(format!(
                "Cannot manage {label} in {name}. The entire file is owned by {owner}."
            )));
        }
        if let Some((other, _)) = self.documents.get(path)
            && other != name
        {
            return Err(Error::validation(format!(
                "Multiple resource paths target the same file: {other} and {name}."
            )));
        }
        Ok(())
    }

    pub fn owner(&self, path: &Path) -> Option<&str> {
        self.owners.get(path).map(|(owner, _)| owner.as_str())
    }

    pub fn parent(&self, path: &Path) -> Option<&str> {
        path.ancestors().skip(1).find_map(|dir| {
            self.owners
                .get(dir)
                .map(|p| p.1.as_str())
                .or_else(|| self.documents.get(dir).map(|d| d.0.as_str()))
        })
    }

    // Only the resulting layout has to be free of file/directory collisions.
    // Avoid rewalking common ancestors for sibling files.
    pub fn check_next(&self, next: &State) -> Result<()> {
        let files = next
            .components
            .values()
            .flat_map(|r| &r.files)
            .map(|file| self.locations[&file.path].resolved.as_path());
        check_directories(files.chain(self.documents.keys().map(PathBuf::as_path)))
    }

    pub fn check_transfer(&self, previous: &Self) -> Result<()> {
        for (path, (name, label)) in &self.documents {
            previous.check_document(path, name, label)?;
        }
        for (path, (name, label)) in &previous.documents {
            self.check_document(path, name, label)?;
        }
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
