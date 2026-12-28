//! Verified originals are always selected by the owner and digest. Portable
//! records never use the private cache or the current working tree as a base.
mod storage;
use crate::error::{Error, Result};
use crate::hash::parse;
use crate::history::Tree;
use crate::paths::{BASES, LOCKFILE};
use crate::state::{Record, Snapshot};
use regex::Regex;
use regpick_policy::Digest;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;
pub use storage::{MergeBase, Storage};
use storage::{directory, invalid};

pub fn sensitive(path: &str, content: &str) -> bool {
    static FILE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|[^/\\]*\.(?:pem|key|p12))$")
            .unwrap()
    });
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"-----BEGIN (?:[A-Za-z0-9_]+ )?PRIVATE KEY-----").unwrap());
    FILE.is_match(path) || KEY.is_match(content)
}

/// Commit-time obligations for portable records. Keep one path per
/// distinct original for diagnostics, with no second copy of the content.
#[derive(Default)]
pub struct Required<'a>(indexmap::IndexMap<&'a str, &'a str>);

fn missing(path: &str) -> Error {
    Error::validation(format!(
        "Missing portable base for {path}. Restore the original before retrying."
    ))
}

impl<'a> Required<'a> {
    pub fn from_records(records: impl Iterator<Item = &'a Record>) -> Result<Self> {
        let mut keys = indexmap::IndexMap::new();
        for file in records
            .filter(|r| r.portable_bases == Some(true))
            .flat_map(|r| &r.files)
        {
            let hash = file.hash.as_deref().ok_or_else(|| missing(&file.path))?;
            keys.insert(hash, file.path.as_str());
        }
        Ok(Self(keys))
    }

    pub fn verify(&self, root: &Path) -> Result<()> {
        if self.0.is_empty() {
            return Ok(());
        }
        let folder = directory(root)?;
        for (&key, &logical) in &self.0 {
            let digest = parse(key).ok_or_else(|| missing(logical))?;
            let dir = folder.as_ref().ok_or_else(|| missing(logical))?;
            let actual = crate::paths::file_hash(&dir.join(key))
                .map_err(|e| invalid(key, e))?
                .ok_or_else(|| missing(logical))?;
            storage::check(&digest, &actual).map_err(|e| invalid(key, e))?;
        }
        Ok(())
    }
}

pub fn inventory(
    root: &Path,
    snapshot: &Snapshot,
    tree: Option<&Tree>,
) -> Option<(usize, Option<usize>)> {
    let folder = directory(root).ok()??;
    let used: HashSet<_> = snapshot
        .state
        .components
        .values()
        .filter(|r| r.portable_bases == Some(true))
        .flat_map(|r| r.files.iter().filter_map(|f| f.hash.as_deref()))
        .collect();
    let mut count = 0;
    let mut committed = tree.map(|_| 0);
    for entry in std::fs::read_dir(folder).ok()? {
        let entry = entry.ok()?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if entry.file_type().ok()?.is_file()
            && parse(&name).is_some()
            && !used.contains(name.as_str())
        {
            count += 1;
            if let Some(tree) = tree
                && tree.has(entry.path())
            {
                *committed.as_mut()? += 1;
            }
        }
    }
    (count > 0).then_some((count, committed))
}

fn compare(tree: Option<&Tree>, path: &Path, expected: Option<Digest>) -> &'static str {
    match tree.and_then(|t| t.hash(path).ok()) {
        None => "unavailable",
        Some(None) => "missing",
        Some(found) if found == expected => "matches",
        Some(_) => "different",
    }
}

#[derive(Default, Serialize)]
pub struct Report {
    storage: Storage,
    total: usize,
    verified: usize,
    unreadable: usize,
    pub files: Vec<File>,
}

#[derive(Serialize)]
pub struct File {
    path: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    head: Option<&'static str>,
}

#[derive(Default)]
pub struct Audit {
    pub tree: Option<Tree>,
    details: bool,
    verified: usize,
    committed: usize,
    total: usize,
    skipped: usize,
    portable: usize,
    checked: HashMap<(Storage, String), (&'static str, Option<&'static str>)>,
}

impl Audit {
    pub fn new(root: &Path, details: bool) -> Self {
        Self {
            tree: details.then(|| Tree::bases(root)).flatten(),
            details,
            ..Self::default()
        }
    }

    pub fn inspect(&mut self, root: &Path, record: &Record) -> Report {
        let storage = Storage::from(record);
        let mut report = Report {
            storage,
            total: record.files.len(),
            ..Report::default()
        };
        for file in &record.files {
            let (status, head) = if let Some(key) = &file.hash
                && let Some(digest) = file.digest()
            {
                *self
                    .checked
                    .entry((storage, key.clone()))
                    .or_insert_with(|| {
                        let status = match storage.available(root, key) {
                            Ok(true) => "verified",
                            Ok(false) => "missing",
                            Err(_) => "unreadable",
                        };
                        let head = (storage == Storage::Portable && self.details).then(|| {
                            compare(
                                self.tree.as_ref(),
                                &Path::new(BASES).join(key),
                                Some(digest),
                            )
                        });
                        (status, head)
                    })
            } else {
                ("unknown_hash", None)
            };
            report.verified += usize::from(status == "verified");
            report.unreadable += usize::from(status == "unreadable");
            self.committed += usize::from(head == Some("matches"));
            report.files.push(File {
                path: file.path.clone(),
                status,
                head,
            });
        }
        self.total += report.total;
        self.verified += report.verified;
        if storage == Storage::Portable {
            self.portable += report.verified;
        }
        self.skipped += record.skipped().len();
        report
    }

    pub fn summary(&self, previous: Option<Digest>) -> Value {
        let lockfile = compare(self.tree.as_ref(), Path::new(LOCKFILE), previous);
        let ready = self.total > 0
            && self.skipped == 0
            && self.portable == self.total
            && self.committed == self.total
            && lockfile == "matches";
        json!({"total":self.total,"verified":self.verified,"portable":self.portable,"committed":self.committed,"skipped":self.skipped,
            "commit":self.tree.as_ref().map(|tree|&tree.commit),"lockfile":lockfile,"ready":ready})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_storage_never_replaces_corrupt_entries() {
        let project = tempfile::tempdir().unwrap();
        let root = &crate::paths::canonical(project.path()).unwrap();
        let key = crate::hash::hash("original");
        Storage::Portable.save(root, &key, "original").unwrap();
        Storage::Portable.save(root, &key, "original").unwrap();
        let path = root.join(BASES).join(&key);
        std::fs::write(&path, "corrupt").unwrap();
        assert!(Storage::Portable.save(root, &key, "original").is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "corrupt");
        assert!(sensitive("src/.env.local", "data"));
        assert!(sensitive("src/lib.ts", "-----BEGIN RSA PRIVATE KEY-----"));
        assert!(!sensitive("env.ts", ""));
    }
}
