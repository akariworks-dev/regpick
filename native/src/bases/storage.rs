//! A portable record can only use the project's verified original.
//! Private records use the project cache, where corruption is a miss.
use crate::atomic;
use crate::cache::{Cache, Kind};
use crate::error::{Error, Result};
use crate::hash::{hash, parse};
use crate::paths::{BASES, metadata};
use crate::state::Record;
use regpick_policy::Digest;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Eq, Hash, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Storage {
    #[default]
    Private,
    Portable,
}

impl From<&Record> for Storage {
    fn from(record: &Record) -> Self {
        match record.portable_bases {
            Some(true) => Self::Portable,
            _ => Self::Private,
        }
    }
}

pub(super) fn directory(root: &Path) -> Result<Option<PathBuf>> {
    let mut folder = root.to_path_buf();
    for part in BASES.split('/') {
        folder.push(part);
        let Some(info) = metadata(&folder)? else {
            return Ok(None);
        };
        if !info.is_dir() || crate::paths::canonical(&folder)? != folder {
            return Err(Error::file(format!(
                "Expected an unlinked directory at {}.",
                folder.display()
            )));
        }
    }
    Ok(Some(folder))
}

fn portable(root: &Path, key: &str) -> Result<Option<(std::fs::File, Digest)>> {
    let expected = parse(key).ok_or_else(|| Error::file("Invalid base hash."))?;
    let Some(folder) = directory(root)? else {
        return Ok(None);
    };
    let path = folder.join(key);
    let Some(info) = metadata(&path)? else {
        return Ok(None);
    };
    if !info.is_file() || crate::paths::canonical(&path)? != path {
        return Err(Error::file("Expected a regular base file."));
    }
    Ok(Some((crate::paths::open_regular(&path)?, expected)))
}

pub(super) fn check(expected: &Digest, actual: &Digest) -> Result<()> {
    if !regpick_policy::same(expected, actual) {
        return Err(Error::file(
            "Checksum mismatch. Restore the original base from source control.",
        ));
    }
    Ok(())
}

fn encoding() -> Error {
    Error::file("Expected valid UTF-8 text.")
}

pub(super) fn invalid(key: &str, error: Error) -> Error {
    let label = if parse(key).is_some() { key } else { "hash" };
    Error::file(format!(
        "Cannot verify portable base {label}. {}",
        error.message
    ))
}

impl Storage {
    /// Only a merge needs the full text. Audit and planning use `available`.
    pub fn read(self, root: &Path, key: &str) -> Result<Option<String>> {
        if self == Self::Private {
            return Ok(Cache::new(root)?
                .read(Kind::Base, key)?
                .filter(|s| hash(s) == key));
        }
        portable(root, key)
            .and_then(|entry| {
                let Some((mut file, expected)) = entry else {
                    return Ok(None);
                };
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)?;
                check(&expected, &crate::hash::digest(&bytes))?;
                Ok(Some(String::from_utf8(bytes).map_err(|_| encoding())?))
            })
            .map_err(|e| invalid(key, e))
    }

    pub fn available(self, root: &Path, key: &str) -> Result<bool> {
        if self == Self::Private {
            return Cache::new(root)?.has_base(key);
        }
        portable(root, key)
            .and_then(|entry| {
                let Some((file, expected)) = entry else {
                    return Ok(false);
                };
                let text = crate::hash::text::inspect(file)?;
                check(&expected, &text.digest)?;
                if !text.utf8 {
                    return Err(encoding());
                }
                Ok(true)
            })
            .map_err(|e| invalid(key, e))
    }

    pub fn save(self, root: &Path, key: &str, content: &str) -> Result<()> {
        if hash(content) != key {
            return Err(Error::file(
                "Incoming registry content does not match the recorded hash.",
            ));
        }
        if self == Self::Private {
            return Cache::new(root)?.write(Kind::Base, key, content);
        }
        let folder = root.join(BASES);
        atomic::ensure_dirs(root, &folder, true).map_err(|e| invalid(key, e))?;
        if self.available(root, key)? {
            return Ok(());
        }
        atomic::publish(
            &folder.join(key),
            content.as_bytes(),
            None,
            Some(0o600),
            || {
                if directory(root)?.as_ref() != Some(&folder) {
                    return Err(Error::file("Cannot create the portable base directory."));
                }
                Ok(())
            },
        )
        .map_err(|e| invalid(key, e))
    }
}
