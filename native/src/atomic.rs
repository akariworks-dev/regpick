//! Same-directory publication. Keep the approved file in place until the
//! replacement is synced. A new file must never clobber a concurrent create.
use crate::error::{Error, Result};
use crate::paths::{file_hash, metadata};
use regpick_policy::{Digest, matches_snapshot};
use std::fs;
use std::io::Write;
use std::path::Path;

#[cfg(feature = "test-support")]
use crate::testing as failures;
mod staged;
pub use staged::{Publication, Staged};

pub fn require_hash(path: &Path, expected: Option<Digest>, message: &str) -> Result<()> {
    let current = file_hash(path)?;
    if !matches_snapshot(current, expected) {
        return Err(Error::validation(message));
    }
    Ok(())
}

pub fn mode(info: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        info.mode() & 0o777
    }
    #[cfg(not(unix))]
    {
        if info.permissions().readonly() {
            0o444
        } else {
            0o666
        }
    }
}

pub fn create_dir(path: &Path, private: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::DirBuilderExt;
        return fs::DirBuilder::new().mode(0o700).create(path);
    }
    #[cfg(not(unix))]
    let _ = private;
    fs::create_dir(path)
}

pub fn ensure_dirs(root: &Path, directory: &Path, private: bool) -> Result<()> {
    let mut path = root.to_path_buf();
    for part in directory
        .strip_prefix(root)
        .map_err(|_| Error::file("Directory outside project."))?
    {
        path.push(part);
        if metadata(&path)?.is_none() {
            match create_dir(&path, private) {
                Ok(()) => sync_directory(path.parent().expect("created directory has a parent"))?,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            }
        }
        if !fs::symlink_metadata(&path)?.is_dir() || crate::paths::canonical(&path)? != path {
            return Err(Error::file(format!(
                "Expected an unlinked directory at {}.",
                path.display()
            )));
        }
    }
    Ok(())
}

pub fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn sync_parent(path: &Path) -> Result<()> {
    #[cfg(feature = "test-support")]
    failures::fail_if(path, failures::Fault::DirectoryFull)?;
    if let Some(parent) = path.parent() {
        sync_directory(parent)?;
    }
    #[cfg(feature = "test-support")]
    failures::published(path);
    Ok(())
}

pub fn publish(
    path: &Path,
    bytes: &[u8],
    expected: Option<Digest>,
    permissions: Option<u32>,
    verify: impl Fn() -> Result<()>,
) -> Result<()> {
    publish_checked(path, bytes, expected, permissions, verify, || Ok(()))
}

/// Run an expensive snapshot check once, after staging and syncing the
/// proposed bytes. The session guard still runs on both sides of staging.
pub fn publish_checked(
    path: &Path,
    bytes: &[u8],
    expected: Option<Digest>,
    permissions: Option<u32>,
    verify: impl Fn() -> Result<()>,
    check: impl FnOnce() -> Result<()>,
) -> Result<()> {
    publish_from(
        path,
        |file| Ok(file.write_all(bytes)?),
        expected,
        permissions,
        verify,
        check,
    )
}

/// Fill a same-directory temporary file before publication. A failed producer
/// (including a backup digest mismatch) discards the entire staged file.
pub fn publish_from(
    path: &Path,
    stage: impl FnOnce(&mut fs::File) -> Result<()>,
    expected: Option<Digest>,
    permissions: Option<u32>,
    verify: impl Fn() -> Result<()>,
    check: impl FnOnce() -> Result<()>,
) -> Result<()> {
    persist(path, stage, expected, permissions, verify, check)?;
    sync_parent(path)
}

/// A published name can exist even if syncing its directory fails. Let
/// the starter record the open handle before that last fallible step.
pub fn create_tracked(
    path: &Path,
    bytes: &[u8],
    verify: impl Fn() -> Result<()>,
    record: impl FnOnce(same_file::Handle, u32),
) -> Result<()> {
    let (handle, permissions) = persist(
        path,
        |file| {
            file.write_all(bytes)?;
            // Obtain all fallible rollback evidence before publishing.
            Ok((
                same_file::Handle::from_file(file.try_clone()?)?,
                mode(&file.metadata()?),
            ))
        },
        None,
        None,
        verify,
        || Ok(()),
    )?;
    record(handle, permissions);
    sync_parent(path)
}

fn persist<T>(
    path: &Path,
    stage: impl FnOnce(&mut fs::File) -> Result<T>,
    expected: Option<Digest>,
    permissions: Option<u32>,
    verify: impl Fn() -> Result<()>,
    check: impl FnOnce() -> Result<()>,
) -> Result<T> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::file("Expected file path."))?;
    let changed = format!(
        "Target changed while writing: {}. Review the pending operation before retrying.",
        path.display()
    );
    verify()?;
    if crate::paths::canonical(parent)? != parent {
        return Err(Error::file(changed));
    }
    let previous = metadata(path)?;
    if previous.is_some() != expected.is_some()
        || previous
            .as_ref()
            .is_some_and(|m| !m.is_file() || m.permissions().readonly())
    {
        return Err(Error::file(changed));
    }
    let permissions = permissions.or_else(|| previous.as_ref().map(mode));
    let mut builder = tempfile::Builder::new();
    builder.prefix(".regpick-").suffix(".tmp");
    #[cfg(unix)]
    if permissions.is_none() {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o666));
    }
    let mut temp = Staged::new(builder.tempfile_in(parent)?);
    let evidence = stage(temp.file())?;
    #[cfg(unix)]
    if let Some(bits) = permissions {
        use std::os::unix::fs::PermissionsExt;
        temp.file()
            .set_permissions(fs::Permissions::from_mode(bits & 0o777))?;
    }
    #[cfg(not(unix))]
    let _ = permissions;
    let publication = if expected.is_some() {
        Publication::Replace
    } else {
        Publication::Create
    };
    temp.publish(path, publication, || {
        #[cfg(feature = "test-support")]
        failures::staged(path);
        check()?;
        verify()?;
        if crate::paths::canonical(parent)? != parent {
            return Err(Error::file(changed));
        }
        require_hash(path, expected, &changed)
    })?;
    Ok(evidence)
}

pub fn remove(
    path: &Path,
    expected: Digest,
    permissions: Option<u32>,
    verify: impl Fn() -> Result<()>,
) -> Result<()> {
    verify()?;
    if crate::paths::canonical(path)? != path {
        return Err(Error::file(format!(
            "Removal target changed: {}",
            path.display()
        )));
    }
    if permissions.is_some_and(|bits| !fs::symlink_metadata(path).is_ok_and(|m| mode(&m) == bits)) {
        return Err(Error::file(format!(
            "Permissions changed while removing: {}",
            path.display()
        )));
    }
    require_hash(
        path,
        Some(expected),
        &format!("File has changed since installation: {}", path.display()),
    )?;
    fs::remove_file(path)?;
    sync_parent(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::digest;
    use std::cell::Cell;

    #[test]
    fn cleanup_preserves_a_replaced_temporary_name() {
        for guard_error in [false, true] {
            let project = tempfile::tempdir().unwrap();
            let dir = crate::paths::canonical(project.path()).unwrap();
            let target = dir.join("file");
            fs::write(&target, b"before").unwrap();
            let alias = std::cell::OnceCell::new();
            let result = publish_checked(
                &target,
                b"proposed",
                Some(digest(b"before")),
                None,
                || Ok(()),
                || {
                    let staged = fs::read_dir(&dir)?
                        .map(|e| e.unwrap().path())
                        .find(|p| p.extension().is_some_and(|ext| ext == "tmp"))
                        .unwrap();
                    fs::rename(&staged, dir.join("moved"))?;
                    fs::write(&staged, b"editor")?;
                    alias.set(staged).unwrap();
                    if guard_error {
                        Err(Error::file("guard"))
                    } else {
                        Ok(())
                    }
                },
            );
            assert!(result.is_err());
            assert_eq!(fs::read(&target).unwrap(), b"before");
            assert_eq!(fs::read(dir.join("moved")).unwrap(), b"proposed");
            assert_eq!(fs::read(alias.get().unwrap()).unwrap(), b"editor");
        }
    }

    #[test]
    fn rechecks_before_publishing_and_preserves_a_racing_save() {
        for old in [None, Some("before")] {
            let project = tempfile::tempdir().unwrap();
            let path = crate::paths::canonical(project.path())
                .unwrap()
                .join("file");
            if let Some(content) = old {
                fs::write(&path, content).unwrap();
            }
            let checked = Cell::new(false);
            let result = publish(&path, b"proposed", old.map(digest), None, || {
                if checked.replace(true) {
                    fs::write(&path, "editor")?;
                }
                Ok(())
            });
            assert!(result.is_err());
            assert_eq!(fs::read(path).unwrap(), b"editor");
            assert_eq!(fs::read_dir(project.path()).unwrap().count(), 1);
        }
    }
}
