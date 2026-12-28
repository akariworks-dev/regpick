//! Project-scoped cache shared with the npm CLI. Names never contain URLs,
//! credentials or source paths. An HTTP cache entry cannot act as a base.
use crate::atomic;
use crate::error::{Error, Result};
use crate::hash::{self, hash};
use crate::paths::{metadata, read_regular};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Http,
    Base,
}

impl Kind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Http => "http-",
            Self::Base => "base-",
        }
    }

    fn name(self, key: &str) -> String {
        format!("{}{}.cache", self.prefix(), hash(key))
    }

    fn parse(name: &str) -> Option<Self> {
        let stem = name.strip_suffix(".cache")?;
        [Self::Http, Self::Base].into_iter().find(|k| {
            stem.strip_prefix(k.prefix())
                .and_then(hash::parse)
                .is_some()
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub bytes: u64,
    pub modified_at: String,
}

pub struct Cache {
    home: PathBuf,
    namespace: String,
}

fn home() -> Result<PathBuf> {
    if let Some(value) = env::var_os("REGPICK_CACHE_DIR").filter(|s| !s.is_empty()) {
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err(Error::new(
                "ConfigError",
                "REGPICK_CACHE_DIR must be an absolute path.",
            ));
        }
        return Ok(path);
    }
    if let Some(path) = env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        return Ok(path);
    }
    #[cfg(windows)]
    if let Some(path) = env::var_os("LOCALAPPDATA") {
        return Ok(path.into());
    }
    let suffix = if cfg!(windows) {
        "AppData/Local"
    } else if cfg!(target_os = "macos") {
        "Library/Caches"
    } else {
        ".cache"
    };
    std::env::home_dir()
        .map(|p| p.join(suffix))
        .ok_or_else(invalid)
}

fn invalid() -> Error {
    Error::file("Cannot access the Regpick cache.")
}

fn private_directory(path: &Path, create: bool, parents: bool) -> Result<bool> {
    if create {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(parents);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(e) = builder.create(path)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(invalid());
        }
    }
    let Some(info) = metadata(path)? else {
        return Ok(false);
    };
    if !info.is_dir() {
        return Err(invalid());
    }
    #[cfg(unix)]
    if !parents {
        use std::os::unix::fs::MetadataExt;
        if info.uid() != rustix::process::getuid().as_raw() || info.mode() & 0o077 != 0 {
            return Err(invalid());
        }
    }
    Ok(true)
}

impl Cache {
    pub fn new(root: &Path) -> Result<Self> {
        Ok(Self {
            home: home()?,
            namespace: format!("v1-{}", hash(root.to_string_lossy().as_bytes())),
        })
    }

    fn directory(&self, create: bool) -> Result<Option<PathBuf>> {
        if create {
            private_directory(&self.home, true, true)?;
        }
        let parent = self.home.join("regpick");
        if !private_directory(&parent, create, false)? {
            return Ok(None);
        }
        let dir = parent.join(&self.namespace);
        if !private_directory(&dir, create, false)? {
            return Ok(None);
        }
        Ok(Some(dir.canonicalize()?))
    }

    pub fn read(&self, kind: Kind, key: &str) -> Result<Option<String>> {
        let Some(dir) = self.directory(false)? else {
            return Ok(None);
        };
        let name = kind.name(key);
        let path = dir.join(&name);
        if !metadata(&path)?.is_some_and(|m| m.is_file()) {
            return Ok(None);
        }
        let Some(mut data) = read_regular(&path)? else {
            return Ok(None);
        };
        if data.get(64) != Some(&b'\n') {
            return Ok(None);
        }
        let mut signed = Vec::with_capacity(name.len() + data.len() - 64);
        signed.extend_from_slice(name.as_bytes());
        signed.extend_from_slice(&data[64..]);
        if hash(signed).as_bytes() != &data[..64] {
            return Ok(None);
        }
        data.drain(..65);
        Ok(String::from_utf8(data).ok())
    }

    pub fn write(&self, kind: Kind, key: &str, payload: &str) -> Result<()> {
        let dir = self.directory(true)?.ok_or_else(invalid)?;
        let name = kind.name(key);
        let file = dir.join(&name);
        let checksum = hash(format!("{name}\n{payload}"));
        let bytes = format!("{checksum}\n{payload}");
        atomic::publish(
            &file,
            bytes.as_bytes(),
            crate::paths::file_hash(&file)?,
            Some(0o600),
            || {
                if self.directory(false)?.as_ref() != Some(&dir) {
                    return Err(invalid());
                }
                Ok(())
            },
        )
    }

    pub fn list(&self) -> Result<Vec<Entry>> {
        let mut entries = vec![];
        let Some(dir) = self.directory(false)? else {
            return Ok(entries);
        };
        for entry in fs::read_dir(dir)? {
            let item = entry?;
            let Some(name) = item.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if Kind::parse(&name).is_none() {
                continue;
            }
            let Some(info) = metadata(&item.path())?.filter(|m| m.is_file()) else {
                continue;
            };
            entries.push(Entry {
                name,
                bytes: info.len(),
                // fs.Stats.mtime uses Math.round(mtimeMs), including fractions.
                modified_at: (DateTime::<Utc>::from(info.modified()?)
                    + chrono::Duration::microseconds(500))
                .to_rfc3339_opts(SecondsFormat::Millis, true),
            });
        }
        entries.sort_unstable_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    fn delete(&self, name: &str) -> Result<bool> {
        if Kind::parse(name).is_none() {
            return Err(invalid());
        }
        let Some(dir) = self.directory(false)? else {
            return Ok(false);
        };
        let file = dir.join(name);
        if !metadata(&file)?.is_some_and(|m| m.is_file()) {
            return Ok(false);
        }
        match fs::remove_file(file) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    pub fn forget_http(&self, url: &str) -> Result<()> {
        self.delete(&Kind::Http.name(url)).map(|_| ())
    }

    pub fn clean(&self, http_only: bool, yes: bool) -> Result<usize> {
        let mut count = 0;
        for entry in self.list()? {
            if http_only && Kind::parse(&entry.name) != Some(Kind::Http) {
                continue;
            }
            if !yes {
                let flag = if http_only { " --http-only" } else { "" };
                return Err(Error::validation(format!(
                    "Review cache list, then run cache clean{flag} --yes in a non-interactive terminal."
                )));
            }
            if self.delete(&entry.name)? {
                count += 1;
            }
        }
        Ok(count)
    }
}
