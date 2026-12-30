//! Evidence captured during one planning pass. The writer rechecks these
//! observations without re-evaluating project code.
use crate::config;
use crate::error::{Error, Result};
use crate::hash::digest;
use crate::paths::{file_hash, metadata, read_regular, utf8};
use indexmap::IndexMap;
use regpick_policy::Digest;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub struct InputFile {
    pub resolved: PathBuf,
    pub hash: Digest,
}

#[derive(Debug, PartialEq, Eq)]
pub struct InputLocation {
    pub resolved: PathBuf,
    pub exists: bool,
    pub regular: bool,
}

impl InputLocation {
    fn new(path: &Path) -> Result<Self> {
        let info = metadata(path)?;
        let resolved = if info.is_some() {
            physical_input(path)?
        } else {
            crate::paths::resolve(Path::new(""), utf8(path)?)?.resolved
        };
        Ok(Self {
            resolved,
            exists: info.is_some(),
            regular: info.is_some_and(|m| m.is_file()),
        })
    }
}

#[derive(Debug, serde::Serialize)]
pub struct Module {
    pub specifier: String,
    pub file: PathBuf,
}

#[derive(Debug, Default)]
pub struct Inputs {
    pub extensions: crate::extensions::Extensions,
    pub modules: Vec<Module>,
    pub files: IndexMap<PathBuf, InputFile>,
    pub locations: IndexMap<PathBuf, InputLocation>,
    pub probes: IndexMap<PathBuf, bool>,
    pub config_sources: Option<Vec<PathBuf>>,
}

fn physical_input(path: &Path) -> Result<PathBuf> {
    let resolved = crate::paths::canonical(path)?;
    utf8(&resolved)?;
    Ok(resolved)
}

fn changed() -> Error {
    Error::validation("Project inputs changed while planning. Retry the command.")
}

fn observe<T: PartialEq>(map: &mut IndexMap<PathBuf, T>, file: &Path, value: T) -> Result<()> {
    if let Some(first) = map.get(file) {
        if *first != value {
            return Err(changed());
        }
    } else {
        map.insert(file.to_owned(), value);
    }
    Ok(())
}

impl Inputs {
    pub fn new(extensions: crate::extensions::Extensions) -> Self {
        Self {
            extensions,
            ..Self::default()
        }
    }
    pub fn absorb(&mut self, other: Inputs) -> Result<()> {
        self.modules.extend(other.modules);
        for (file, value) in other.files {
            observe(&mut self.files, &file, value)?;
        }
        for (file, value) in other.locations {
            observe(&mut self.locations, &file, value)?;
        }
        for (file, value) in other.probes {
            observe(&mut self.probes, &file, value)?;
        }
        Ok(())
    }

    pub fn skip(&mut self, path: &Path, resolved: &Path, hash: Option<Digest>) -> Result<()> {
        if let Some(hash) = hash {
            observe(
                &mut self.files,
                path,
                InputFile {
                    resolved: resolved.into(),
                    hash,
                },
            )?;
        }
        observe(
            &mut self.locations,
            path,
            InputLocation {
                resolved: resolved.into(),
                exists: hash.is_some(),
                regular: hash.is_some(),
            },
        )
    }

    pub fn probe(&mut self, path: &Path) -> Result<bool> {
        let exists = path.exists();
        observe(&mut self.probes, path, exists)?;
        Ok(exists)
    }

    pub fn exists(&mut self, path: &Path) -> Result<bool> {
        let location = InputLocation::new(path)?;
        let exists = location.exists;
        observe(&mut self.locations, path, location)?;
        Ok(exists)
    }

    pub fn read(&mut self, path: &Path) -> Result<Vec<u8>> {
        let resolved = physical_input(path)?;
        let data = read_regular(&resolved)?.ok_or_else(changed)?;
        observe(
            &mut self.files,
            path,
            InputFile {
                resolved,
                hash: digest(&data),
            },
        )?;
        Ok(data)
    }

    pub fn verify(&self, root: &Path) -> Result<()> {
        if !self.modules.is_empty()
            && !crate::plugins::modules_match(root, self.extensions, &self.modules)?
        {
            return Err(changed());
        }
        if let Some(files) = &self.config_sources
            && *files != config::discover(root)?
        {
            return Err(changed());
        }
        for (path, first) in &self.probes {
            if path.exists() != *first {
                return Err(changed());
            }
        }
        for (path, first) in &self.locations {
            if InputLocation::new(path)? != *first {
                return Err(changed());
            }
        }
        for (path, first) in &self.files {
            if crate::paths::canonical(path).ok().as_ref() != Some(&first.resolved)
                || file_hash(&first.resolved)? != Some(first.hash)
            {
                return Err(changed());
            }
        }
        Ok(())
    }
}
