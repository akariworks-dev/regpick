//! Scaffold only a new direct child. Do not initialize a project, execute
//! the generated extension, install packages or modify a shell profile.
use crate::atomic;
use crate::error::{Error, Result};
use crate::hash::digest;
use crate::invocation::Invocation;
use crate::paths::metadata;
use indexmap::IndexMap;
use regpick_policy::Digest;
use same_file::Handle;
use std::fs;
use std::path::{Path, PathBuf};

type Files = IndexMap<String, String>;

fn valid_name(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && !matches!(
            name,
            "con"
                | "prn"
                | "aux"
                | "nul"
                | "regpick"
                | "shadcn"
                | "http"
                | "https"
                | "file"
                | "components"
        )
        && !matches!(
            name.as_bytes(),
            [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
        )
}

fn files(kind: &str, name: &str) -> Result<Files> {
    if !valid_name(name) {
        return Err(Error::validation(
            "Choose a non-reserved directory name with 1–64 lowercase letters, digits or hyphens, starting with a letter.",
        ));
    }
    let package = crate::package();
    let mut templates: IndexMap<String, IndexMap<String, Vec<String>>> =
        serde_json::from_str(include_str!("../assets/starters.json")).expect("built-in templates");
    let template = templates
        .swap_remove(kind)
        .ok_or_else(|| Error::validation("Invalid project template."))?;
    template
        .into_iter()
        .map(|(path, lines)| {
            if Path::new(&path).file_name() != Some(path.as_ref())
                || path.contains(['/', '\\', ':'])
            {
                return Err(Error::validation("Invalid starter path."));
            }
            let text = lines
                .join("\n")
                .replace("{{name}}", name)
                .replace("{{version}}", crate::version())
                .replace("{{node}}", package.engines.node);
            Ok((path, text))
        })
        .collect()
}

// Keep the original directory handle alive across writes and rollback.
// Never recursively remove a directory or discard edits made by a user.
struct Created {
    path: PathBuf,
    hash: Digest,
    permissions: u32,
    handle: Handle,
}

struct Publishing<'a> {
    path: &'a Path,
    handle: Handle,
    created: Vec<Created>,
    complete: bool,
}
impl<'a> Publishing<'a> {
    fn start(path: &'a Path) -> Result<Self> {
        fs::create_dir(path).map_err(|_| {
            Error::file(format!(
                "Cannot create {}. Choose a new directory.",
                path.display()
            ))
        })?;
        Ok(Self {
            path,
            handle: Handle::from_path(path)?,
            created: vec![],
            complete: false,
        })
    }

    fn verify(path: &Path, handle: &Handle) -> Result<()> {
        if crate::paths::canonical(path)? != path || Handle::from_path(path)? != *handle {
            return Err(Error::file(
                "The new project directory changed during creation.",
            ));
        }
        Ok(())
    }

    fn write(&mut self, files: &Files) -> Result<()> {
        for (name, content) in files {
            let path = self.path.join(name);
            let (directory, identity) = (self.path, &self.handle);
            atomic::create_tracked(
                &path,
                content.as_bytes(),
                || {
                    crate::runtime::check()?;
                    Self::verify(directory, identity)
                },
                |handle, permissions| {
                    self.created.push(Created {
                        path: path.clone(),
                        hash: digest(content),
                        permissions,
                        handle,
                    });
                },
            )?;
        }
        crate::runtime::check()?;
        Self::verify(self.path, &self.handle)?;
        self.complete = true;
        Ok(())
    }
}

impl Drop for Publishing<'_> {
    fn drop(&mut self) {
        if self.complete {
            return;
        }
        for file in &self.created {
            let _ = atomic::remove(&file.path, file.hash, Some(file.permissions), || {
                Self::verify(self.path, &self.handle)?;
                if Handle::from_path(&file.path)? != file.handle {
                    return Err(Error::file("The starter file was replaced."));
                }
                Ok(())
            });
        }
        if Self::verify(self.path, &self.handle).is_ok() {
            let _ = fs::remove_dir(self.path);
        }
    }
}

pub fn run(args: &Invocation, kind: &str, name: &str) -> Result<()> {
    let files = files(kind, name)?;
    let directory = args.root.join(name);
    let label = crate::error::field(&directory.to_string_lossy());
    if metadata(&directory)?.is_some() {
        return Err(Error::validation(format!(
            "Destination already exists: {label}"
        )));
    }
    args.ui().notify(crate::interaction::Notice::Starter {
        kind,
        label: &label,
        files: files.keys().map(String::as_str).collect(),
    });
    if args.preview {
        return Ok(());
    }
    if !args.approved {
        if !args.guided {
            return Err(Error::validation(
                "Preview with --dry-run, then pass --yes to create the project.",
            ));
        }
        args.ui().confirm(crate::interaction::Confirm::Create)?;
    }
    Publishing::start(&directory)?.write(&files)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_keeps_a_concurrent_replacement_even_with_identical_bytes() {
        let root = tempfile::tempdir().unwrap();
        let directory = crate::paths::canonical(root.path()).unwrap().join("demo");
        let files = files("registry", "demo").unwrap();
        let mut job = Publishing::start(&directory).unwrap();
        fs::write(directory.join("label.ts"), "user").unwrap();
        assert!(job.write(&files).is_err());
        let target = directory.join("package.json");
        fs::rename(&target, root.path().join("old")).unwrap();
        fs::write(&target, &files["package.json"]).unwrap();
        drop(job);
        assert_eq!(fs::read_to_string(target).unwrap(), files["package.json"]);
        assert!(!directory.join("regpick.config.json").exists());
    }

    #[test]
    fn exclusive_directory_and_partial_publication() {
        let root = tempfile::tempdir().unwrap();
        let directory = crate::paths::canonical(root.path()).unwrap().join("demo");
        let files = files("registry", "demo").unwrap();
        let mut job = Publishing::start(&directory).unwrap();
        assert!(Publishing::start(&directory).is_err());
        fs::write(directory.join("label.ts"), "user").unwrap();
        assert!(job.write(&files).is_err());
        fs::write(directory.join("package.json"), "edit").unwrap();
        drop(job);
        assert_eq!(
            fs::read_to_string(directory.join("label.ts")).unwrap(),
            "user"
        );
        assert_eq!(
            fs::read_to_string(directory.join("package.json")).unwrap(),
            "edit"
        );
        assert!(!directory.join("regpick.config.json").exists());
    }
}
