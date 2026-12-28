//! Evidence captured during one planning pass. The writer rechecks these
//! observations without re-evaluating project code.
use crate::config;
use crate::error::{Error, Result};
use crate::hash::digest;
use crate::paths::{file_hash, metadata, read_regular};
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
            path.canonicalize()?
        } else {
            path.to_owned()
        };
        Ok(Self {
            resolved,
            exists: info.is_some(),
            regular: info.is_some_and(|m| m.is_file()),
        })
    }
}

#[derive(Debug, Default)]
pub struct Inputs {
    pub files: IndexMap<PathBuf, InputFile>,
    pub locations: IndexMap<PathBuf, InputLocation>,
    pub probes: IndexMap<PathBuf, bool>,
    pub config_sources: Option<Vec<PathBuf>>,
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
        let resolved = path.canonicalize()?;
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
            if path.canonicalize().ok().as_ref() != Some(&first.resolved)
                || file_hash(&first.resolved)? != Some(first.hash)
            {
                return Err(changed());
            }
        }
        Ok(())
    }
}
