//! Read immutable, regular Git blobs. Never check out a tree, execute filters
//! or run project code from history. A single batch process serves all reads.
use crate::error::{Error, Result};
use crate::paths::{BASES, LOCKFILE, slashes};
use crate::runtime;
use path_clean::PathClean;
use regpick_policy::Digest;
use sha2::{Digest as _, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};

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
        .kill_on_drop(true)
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
        let output = Git::output(command.args(["HEAD", "--"]).args(&files))?;
        for row in String::from_utf8_lossy(&output).lines() {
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

/// Keep ownership outside the cancellable future. An early return or
/// cancellation reaps the process before the caller can release its lock.
struct Git {
    child: Child,
    reader: BufReader<ChildStdout>,
}

impl Drop for Git {
    fn drop(&mut self) {
        if self.child.id().is_some() {
            runtime::finish(async {
                let _ = self.child.kill().await;
            });
        }
    }
}

impl Git {
    fn start(command: &mut Command) -> Result<Self> {
        let mut child = runtime::run(async { Ok(command.stdout(Stdio::piped()).spawn()?) })?;
        let reader = BufReader::with_capacity(32 * 1024, child.stdout.take().ok_or_else(invalid)?);
        Ok(Self { child, reader })
    }

    fn collect<T>(
        command: &mut Command,
        read: impl AsyncFnOnce(&mut BufReader<ChildStdout>) -> Result<T>,
    ) -> Result<T> {
        let mut process = Self::start(command)?;
        runtime::run(async {
            let value = read(&mut process.reader).await?;
            if !process.child.wait().await?.success() {
                return Err(invalid());
            }
            Ok(value)
        })
    }

    fn output(command: &mut Command) -> Result<Vec<u8>> {
        Self::collect(command, async |reader| {
            let mut output = Vec::new();
            reader.read_to_end(&mut output).await?;
            Ok(output)
        })
    }

    async fn copy(&mut self, oid: &str, dest: &mut impl Write) -> Result<()> {
        let input = self.child.stdin.as_mut().ok_or_else(invalid)?;
        input.write_all(format!("{oid}\n").as_bytes()).await?;
        input.flush().await?;
        let mut header = String::new();
        self.reader.read_line(&mut header).await?;
        let mut fields = header.split_ascii_whitespace();
        if fields.next() != Some(oid) || fields.next() != Some("blob") {
            return Err(invalid());
        }
        let mut left = fields
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|&size| size <= 32 * 1024 * 1024)
            .ok_or_else(invalid)?;
        if fields.next().is_some() || !header.ends_with('\n') {
            return Err(invalid());
        }
        while left > 0 {
            let chunk = self.reader.fill_buf().await?;
            if chunk.is_empty() {
                return Err(invalid());
            }
            let n = left.min(chunk.len());
            dest.write_all(&chunk[..n])?;
            self.reader.consume(n);
            left -= n;
        }
        if self.reader.read_u8().await? != b'\n' {
            return Err(invalid());
        }
        Ok(())
    }
}

/// Parse the NUL-delimited listing incrementally. Retain relative paths
/// and object IDs, never a second copy of the complete Git listing.
async fn read_tree(reader: &mut BufReader<ChildStdout>) -> Result<HashMap<PathBuf, String>> {
    let mut entries = HashMap::new();
    let mut row = Vec::new();
    loop {
        row.clear();
        if reader.read_until(0, &mut row).await? == 0 {
            return Ok(entries);
        }
        let row = std::str::from_utf8(row.strip_suffix(&[0]).ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        let (meta, path) = row.split_once('\t').ok_or_else(invalid)?;
        let mut fields = meta.split_ascii_whitespace();
        if !matches!(fields.next(), Some("100644" | "100755")) || fields.next() != Some("blob") {
            continue;
        }
        let oid = fields.next().filter(|s| object_id(s)).ok_or_else(invalid)?;
        let path = Path::new(path);
        if path.as_os_str().is_empty()
            || !path
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
            || entries.insert(path.to_owned(), oid.to_owned()).is_some()
        {
            return Err(invalid());
        }
    }
}

pub struct Tree {
    root: PathBuf,
    pub commit: String,
    entries: HashMap<PathBuf, String>,
    batch: RefCell<Option<Git>>,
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
        let resolved = Git::output(git(root).args([
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{revision}^{{commit}}"),
        ]))?;
        let commit = std::str::from_utf8(&resolved)
            .map_err(|_| invalid())?
            .trim()
            .to_owned();
        if !object_id(&commit) {
            return Err(invalid());
        }
        let entries = Git::collect(
            git(root)
                .args(["ls-tree", "-r", "-z", &commit, "--"])
                .args(paths),
            read_tree,
        )?;
        Ok(Self {
            root: root.into(),
            commit,
            entries,
            batch: RefCell::default(),
        })
    }

    pub fn has(&self, path: impl AsRef<Path>) -> bool {
        self.lookup(path.as_ref()).is_some()
    }

    fn lookup(&self, path: &Path) -> Option<&str> {
        let relative = path.strip_prefix(&self.root).unwrap_or(path);
        self.entries.get(&relative.clean()).map(String::as_str)
    }

    fn copy(&self, path: &Path, dest: &mut impl Write) -> Result<bool> {
        let Some(oid) = self.lookup(path) else {
            return Ok(false);
        };
        let mut batch = self.batch.borrow_mut();
        if batch.is_none() {
            *batch = Some(Git::start(
                git(&self.root)
                    .args(["cat-file", "--batch"])
                    .stdin(Stdio::piped()),
            )?);
        }
        if let Err(e) = runtime::run(batch.as_mut().expect("started").copy(oid, dest)) {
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
