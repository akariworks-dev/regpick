//! Read immutable, regular Git blobs. Never check out a tree, execute filters
//! or run project code from history. A single batch process serves all reads.
use crate::error::{Error, Result};
use crate::paths::{BASES, LOCKFILE, slashes};
use path_clean::PathClean;
use regpick_policy::Digest;
use sha2::{Digest as _, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

fn git(root: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .args([
            "--no-pager",
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .current_dir(root)
        .stderr(Stdio::null())
        .stdin(Stdio::null());
    command
}

fn invalid() -> Error {
    Error::validation(
        "Cannot read the installation commit. Check --from, the local Git history and the project directory.",
    )
}

fn object_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

/// Installation hints, never proof. Limit the pathspec and both logs,
/// preferring commits that added a file. The track planner independently
/// verifies the selected commit and every blob before writing metadata.
pub fn candidates<'a>(
    root: &Path,
    paths: impl Iterator<Item = &'a str>,
) -> Result<Vec<(String, String)>> {
    let mut files = indexmap::IndexSet::new();
    for path in paths {
        files.insert(path);
        if files.len() == 32 {
            break;
        }
    }
    if files.is_empty() {
        return Ok(vec![]);
    }
    let mut hints = indexmap::IndexMap::new();
    for initial in [true, false] {
        let mut command = git(root);
        command.args([
            "--literal-pathspecs",
            "log",
            "--no-show-signature",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "-6",
            "--format=%H%x09%cs%x09%s",
        ]);
        if initial {
            command.arg("--diff-filter=A");
        }
        let output = command.args(["HEAD", "--"]).args(&files).output()?;
        if !output.status.success() {
            return Err(invalid());
        }
        for row in String::from_utf8_lossy(&output.stdout).lines() {
            let mut fields = row.splitn(3, '\t');
            let (Some(id), Some(date), Some(subject)) =
                (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            if object_id(id) {
                let caption = subject
                    .chars()
                    .take(90)
                    .collect::<String>()
                    .replace('\t', " ");
                hints.insert(id.to_owned(), format!("{} {date} {caption}", &id[..12]));
            }
        }
    }
    Ok(hints.into_iter().collect())
}

struct Batch {
    process: Child,
    reader: BufReader<ChildStdout>,
    requests: ChildStdin,
}

impl Drop for Batch {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

impl Batch {
    fn start(root: &Path) -> Result<Self> {
        let mut process = git(root)
            .args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let reader = BufReader::new(process.stdout.take().ok_or_else(invalid)?);
        let requests = process.stdin.take().ok_or_else(invalid)?;
        Ok(Self {
            process,
            reader,
            requests,
        })
    }

    fn copy(&mut self, oid: &str, dest: &mut impl Write) -> Result<()> {
        writeln!(self.requests, "{oid}")?;
        self.requests.flush()?;
        let mut header = String::new();
        self.reader.read_line(&mut header)?;
        let mut fields = header.split_ascii_whitespace();
        if fields.next() != Some(oid) || fields.next() != Some("blob") {
            return Err(invalid());
        }
        let size = fields
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or_else(invalid)?;
        if size > 32 * 1024 * 1024
            || std::io::copy(&mut self.reader.by_ref().take(size), dest)? != size
        {
            return Err(invalid());
        }
        let mut end = [0];
        self.reader.read_exact(&mut end)?;
        if end != *b"\n" {
            return Err(invalid());
        }
        Ok(())
    }
}

pub struct Tree {
    root: PathBuf,
    pub commit: String,
    entries: HashMap<PathBuf, String>,
    batch: RefCell<Option<Batch>>,
}

impl Tree {
    pub fn bases(root: &Path) -> Option<Self> {
        Self::open(root, "HEAD", &[LOCKFILE, BASES]).ok()
    }

    pub fn installation(root: &Path, revision: &str) -> Result<Self> {
        Self::open(root, revision, &["."]).map_err(|_| invalid())
    }

    fn open(root: &Path, revision: &str, paths: &[&str]) -> Result<Self> {
        if revision.trim().is_empty()
            || revision.starts_with('-')
            || revision.contains(['\0', '\r', '\n'])
        {
            return Err(invalid());
        }
        let resolved = git(root)
            .args([
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{revision}^{{commit}}"),
            ])
            .output()?;
        let commit = std::str::from_utf8(&resolved.stdout)
            .map_err(|_| invalid())?
            .trim()
            .to_owned();
        if !resolved.status.success() || !object_id(&commit) {
            return Err(invalid());
        }
        let tree = git(root)
            .args(["ls-tree", "-r", "-z", &commit, "--"])
            .args(paths)
            .output()?;
        if !tree.status.success() {
            return Err(invalid());
        }
        let mut entries = HashMap::new();
        for row in std::str::from_utf8(&tree.stdout)
            .map_err(|_| invalid())?
            .split_terminator('\0')
        {
            let (meta, path) = row.split_once('\t').ok_or_else(invalid)?;
            let mut fields = meta.split_ascii_whitespace();
            if !matches!(fields.next(), Some("100644" | "100755")) || fields.next() != Some("blob")
            {
                continue;
            }
            let oid = fields.next().filter(|s| object_id(s)).ok_or_else(invalid)?;
            let absolute = root.join(path).clean();
            if !absolute.starts_with(root) {
                return Err(invalid());
            }
            entries.insert(absolute, oid.to_owned());
        }
        Ok(Self {
            root: root.into(),
            commit,
            entries,
            batch: RefCell::default(),
        })
    }

    pub fn has(&self, path: impl AsRef<Path>) -> bool {
        self.entries.contains_key(&self.root.join(path).clean())
    }

    fn copy(&self, path: &Path, dest: &mut impl Write) -> Result<bool> {
        let Some(oid) = self.entries.get(&self.root.join(path).clean()) else {
            return Ok(false);
        };
        let mut batch = self.batch.borrow_mut();
        if batch.is_none() {
            *batch = Some(Batch::start(&self.root)?);
        }
        if let Err(e) = batch.as_mut().expect("started").copy(oid, dest) {
            *batch = None;
            return Err(e);
        }
        Ok(true)
    }

    pub fn read(&self, path: &Path) -> Result<Vec<u8>> {
        let mut bytes = vec![];
        if !self.copy(path, &mut bytes)? {
            return Err(Error::file("Missing file in the installation commit."));
        }
        Ok(bytes)
    }

    pub fn hash(&self, path: &Path) -> Result<Option<Digest>> {
        let mut digest = Sha256::new();
        let present = self
            .copy(path, &mut crate::hash::HashSink(&mut digest))
            .map_err(|_| {
                Error::validation(format!(
                    "Cannot read the original Git blob for {}.",
                    slashes(path)
                ))
            })?;
        Ok(present.then(|| digest.finalize().into()))
    }
}
