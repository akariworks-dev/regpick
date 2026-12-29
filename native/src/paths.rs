//! Logical paths identify claims in the lockfile. Physical paths identify
//! destinations on disk. Check both before reading any target bytes.
use crate::error::{Error, Result};
use path_clean::PathClean;
use regpick_policy::Digest;
use sha2::{Digest as _, Sha256};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub const LOCKFILE: &str = "regpick.lock.json";
pub const JOURNAL: &str = ".regpick-journal.json";
pub const WRITER: &str = ".regpick-lock";
pub const BASES: &str = ".regpick/bases";

/// Use the same physical path spelling that Node records in cache keys,
/// the v5 journal and module snapshots. Preserve verbatim Windows paths
/// when shortening them would change the target.
pub fn canonical(path: &Path) -> io::Result<PathBuf> {
    #[cfg(windows)]
    {
        dunce::canonicalize(path)
    }
    #[cfg(not(windows))]
    {
        path.canonicalize()
    }
}

// Paths in approvals, questions and the journal are JSON strings. A
// replacement character would collapse distinct physical identities.
pub(crate) fn utf8(path: &Path) -> Result<&str> {
    path.to_str()
        .ok_or_else(|| Error::validation("Expected a UTF-8 project path."))
}

/// Canonical directory shared by command adapters and embedded projects.
/// Both the supplied name and the resolved path must be valid UTF-8.
pub fn project_root(path: &Path) -> Result<PathBuf> {
    utf8(path)?;
    let root = canonical(path)?;
    utf8(&root)?;
    if !root.is_dir() {
        return Err(Error::validation("Expected a project directory."));
    }
    Ok(root)
}

pub fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::file(format!(
            "Cannot inspect {}. {e}",
            path.display()
        ))),
    }
}

pub(crate) fn open_regular(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(Error::file(format!(
            "Expected a regular file: {}",
            path.display()
        )));
    }
    Ok(file)
}

fn regular(path: &Path) -> Result<Option<File>> {
    let Some(info) = metadata(path)? else {
        return Ok(None);
    };
    if !info.is_file() {
        return Err(Error::file(format!(
            "Expected a regular file: {}",
            path.display()
        )));
    }
    open_regular(path).map(Some)
}

pub fn read_regular(path: &Path) -> Result<Option<Vec<u8>>> {
    let Some(mut file) = regular(path)? else {
        return Ok(None);
    };
    let mut bytes = vec![];
    file.read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

pub fn protected(relative: &Path) -> bool {
    let normalized = slashes(relative).to_ascii_lowercase();
    let mut parts = normalized.split('/');
    match parts.next() {
        Some(LOCKFILE | JOURNAL | WRITER) => true,
        Some(".regpick") => matches!(parts.next(), None | Some("bases")),
        _ => false,
    }
}

fn inside(root: &Path, path: &Path) -> bool {
    path != root && path.starts_with(root)
}

fn protection(root: &Path, path: &Path) -> (bool, bool) {
    // Relative paths also expose Git directories above the checkout when
    // an explicitly permitted destination is in a sibling project.
    let outside;
    let relative = match path.strip_prefix(root) {
        Ok(relative) => relative,
        Err(_) => {
            outside = pathdiff::diff_paths(path, root).unwrap_or_else(|| path.to_owned());
            &outside
        }
    };
    let git = slashes(relative)
        .split('/')
        .any(|part| part.eq_ignore_ascii_case(".git"));
    (git, protected(relative))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Location {
    logical_inside: bool,
    physical_inside: bool,
    pub special: bool,
    // Mode of the recorded entry or closest existing ancestor. Removal
    // approval must bind this even when the file is absent.
    pub mode: u32,
    pub resolved: PathBuf,
    pub blocked_by: Option<String>,
}

impl Location {
    pub fn external(&self) -> bool {
        !self.logical_inside || !self.physical_inside
    }

    fn file_path(&self) -> Result<&Path> {
        if let Some(path) = &self.blocked_by {
            return Err(Error::validation(format!(
                "Expected a regular file: {path}"
            )));
        }
        Ok(&self.resolved)
    }

    pub fn open(&self) -> Result<Option<File>> {
        regular(self.file_path()?)
    }

    pub fn read(&self) -> Result<Option<Vec<u8>>> {
        read_regular(self.file_path()?)
    }

    pub fn hash(&self) -> Result<Option<Digest>> {
        file_hash(self.file_path()?)
    }
}

/// Resolve existing parent links even for a missing leaf. A directory or
/// blocking parent is a finding during inspection, never a write target.
pub fn locate(root: &Path, name: &str) -> Result<Location> {
    locate_with(root, name, || Ok(false))
}

/// Inspection loads project settings only when a logical or physical name
/// escapes the project. Changing the policy never permits Git or state files.
pub fn locate_with(
    root: &Path,
    name: &str,
    permit_external: impl FnOnce() -> Result<bool>,
) -> Result<Location> {
    use regpick_policy::{PathAccess, path_access};
    let absolute = root.join(name).clean();
    let dest = resolve_at(root, &absolute)?;
    let (git, state) = protection(root, &absolute);
    let (resolved_git, resolved_state) = protection(root, &dest.resolved);
    let allowed = dest.external() && permit_external()?;
    match path_access(
        dest.logical_inside,
        dest.physical_inside,
        git || resolved_git,
        state || resolved_state,
        allowed,
    ) {
        PathAccess::Outside => {
            return Err(Error::validation(format!(
                "Refusing to access a path outside project: {}",
                absolute.display()
            )));
        }
        PathAccess::Git => {
            return Err(Error::validation(format!(
                "Protected Git metadata path: {}",
                absolute.display()
            )));
        }
        PathAccess::State => {
            return Err(Error::validation(
                "Cannot install files over regpick state files.",
            ));
        }
        PathAccess::Project | PathAccess::External => {}
    }
    if dest.special {
        return Err(Error::validation(format!(
            "Expected a regular file: {}",
            absolute.display()
        )));
    }
    Ok(dest)
}

/// Ownership checks must also see unsafe legacy destinations. Only locate
/// and locate_with authorize access through a logical path.
pub fn resolve(root: &Path, name: &str) -> Result<Location> {
    resolve_at(root, &root.join(name).clean())
}

fn resolve_at(root: &Path, absolute: &Path) -> Result<Location> {
    let mut parent = absolute;
    let info = loop {
        match fs::symlink_metadata(parent) {
            Ok(info) => break info,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                parent = parent
                    .parent()
                    .ok_or_else(|| Error::file(format!("Cannot resolve {}", absolute.display())))?;
            }
            Err(_) => {
                return Err(Error::file(format!(
                    "Failed to resolve {}",
                    absolute.display()
                )));
            }
        }
    };
    let physical = canonical(parent)
        .map_err(|_| Error::file(format!("Failed to resolve {}", absolute.display())))?;
    let suffix = absolute.strip_prefix(parent).expect("ancestor");
    let resolved = if suffix.as_os_str().is_empty() {
        physical
    } else {
        physical.join(suffix)
    };
    // A UTF-8 logical name may still traverse a link to a non-UTF-8 path.
    utf8(&resolved)?;
    let special = parent == absolute && !info.is_dir() && !info.is_file();
    let blocked = if parent == absolute {
        info.is_dir()
    } else {
        !fs::metadata(parent)?.is_dir()
    };
    Ok(Location {
        logical_inside: inside(root, absolute),
        physical_inside: inside(root, &resolved),
        special,
        mode: crate::atomic::mode(&info),
        resolved,
        blocked_by: blocked.then(|| slashes(parent.strip_prefix(root).unwrap_or(parent))),
    })
}

/// A source may be local even when a directory in its path contains a colon.
pub fn local_source(source: &str) -> bool {
    if source.starts_with("file://") {
        return true;
    }
    !source.split_once("://").is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.+-".contains(&c))
    })
}

pub fn relative_path(source: &str) -> String {
    if source.starts_with(['/', '\\'])
        || (source.as_bytes().get(1) == Some(&b':')
            && source.as_bytes().get(2).is_some_and(|c| b"/\\".contains(c)))
    {
        source.into()
    } else {
        source.replace('\\', "/")
    }
}

pub fn manifest_location(source: &str) -> Result<String> {
    if let Some(rest) = source.strip_prefix("shadcn://") {
        return Ok(format!("https://ui.shadcn.com/r/{rest}"));
    }
    if !local_source(source) {
        if (source.contains("ui.shadcn.com")
            || (source.contains("/r/") && source.ends_with(".json")))
            && source.contains("/blob/")
            && let Ok(mut url) = url::Url::parse(source)
            && matches!(url.scheme(), "http" | "https")
            && url.host_str() == Some("github.com")
        {
            let path = url.path().replacen("/blob/", "/", 1);
            url.set_path(&path);
            url.set_host(Some("raw.githubusercontent.com"))
                .expect("valid host");
            return Ok(url.into());
        }
        return Ok(source.to_owned());
    }
    let path = if source.starts_with("file://") {
        url::Url::parse(source)
            .ok()
            .and_then(|u| u.to_file_path().ok())
            .ok_or_else(|| Error::validation(format!("Invalid registry: {source}.")))?
    } else {
        PathBuf::from(relative_path(source))
    };
    if source.ends_with(".json") {
        Ok(path.to_string_lossy().into_owned())
    } else {
        Ok(path
            .join("registry.json")
            .clean()
            .to_string_lossy()
            .into_owned())
    }
}

/// Keep display paths portable. Only a separate, normalized key is used for
/// source identity. The identity itself does not follow registry symlinks.
pub fn source_id(root: &Path, source: &str) -> Result<String> {
    let location = manifest_location(source)?;
    if local_source(source) {
        Ok(root.join(location).clean().to_string_lossy().into_owned())
    } else {
        Ok(location)
    }
}

pub fn file_hash(path: &Path) -> Result<Option<Digest>> {
    copy_hash(path, &mut io::sink())
}

/// Compute the digest of exactly the bytes copied. Callers must only
/// publish staged data after comparing that digest with the approved one.
pub fn copy_hash(path: &Path, out: &mut impl io::Write) -> Result<Option<Digest>> {
    let Some(mut file) = regular(path)? else {
        return Ok(None);
    };
    copy_hash_from(&mut file, out).map(Some)
}

pub(crate) fn copy_hash_from(file: &mut File, out: &mut impl io::Write) -> Result<Digest> {
    let mut sha = Sha256::new();
    let mut buf = [0; 32 * 1024];
    loop {
        crate::runtime::check()?;
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        sha.update(&buf[..n]);
        out.write_all(&buf[..n])?;
    }
    Ok(sha.finalize().into())
}
