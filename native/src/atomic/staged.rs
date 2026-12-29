//! A temporary name can be moved or replaced while a writer is checking
//! its inputs. Check the open file's identity before using that name for
//! either publication or cleanup, including failed writes and renames.
use crate::error::{Error, Result};
use same_file::Handle;
use std::fs::{self, File};
use std::path::Path;
use tempfile::NamedTempFile;

pub enum Publication {
    Create,
    Replace,
}

pub struct Staged(Option<NamedTempFile>);

fn owns_name(temp: &NamedTempFile) -> std::io::Result<bool> {
    Ok(fs::symlink_metadata(temp.path())?.is_file()
        && Handle::from_path(temp.path())? == Handle::from_file(temp.as_file().try_clone()?)?)
}

impl Staged {
    pub fn new(mut temp: NamedTempFile) -> Self {
        temp.disable_cleanup(true);
        Self(Some(temp))
    }

    pub fn file(&mut self) -> &mut File {
        self.0.as_mut().expect("unpublished file").as_file_mut()
    }

    /// Flush before running the final evidence check. The caller cannot
    /// accidentally publish unsynced contents or modify them after checking.
    pub fn publish(
        mut self,
        path: &Path,
        mode: Publication,
        check: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        #[cfg(feature = "test-support")]
        super::failures::fail_if(path, super::failures::Fault::StorageFull)?;
        self.file().sync_all()?;
        check()?;
        if !owns_name(self.0.as_ref().expect("unpublished file"))? {
            return Err(Error::file(format!(
                "Temporary file changed while writing: {}. Review the pending operation before retrying.",
                path.display()
            )));
        }
        #[cfg(feature = "test-support")]
        super::failures::fail_if(path, super::failures::Fault::DenyPublication)?;
        let temp = self.0.take().expect("unpublished file");
        let result = match mode {
            Publication::Create => temp.persist_noclobber(path),
            Publication::Replace => temp.persist(path),
        };
        if let Err(failure) = result {
            self.0 = Some(failure.file);
            return Err(failure.error.into());
        }
        Ok(())
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if let Some(temp) = &mut self.0
            && owns_name(temp).unwrap_or(false)
        {
            temp.disable_cleanup(false);
        }
    }
}
