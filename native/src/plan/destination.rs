//! Resolve every destination before opening any target. The order here is
//! also the stable order used for previews and the journal.
use crate::config::Config;
use crate::error::{Error, Result};
use crate::layout::check_directories;
use crate::paths::{Location, locate_with, slashes};
use crate::registry::{File, Item};
use indexmap::IndexSet;
use path_clean::PathClean;
use std::path::{Path, PathBuf};

pub struct Destination<'a> {
    pub item: &'a Item,
    pub file: &'a File,
    pub path: String,
    pub location: Location,
}

pub fn path(root: &Path, config: &Config, item: &Item, file: &File) -> Result<String> {
    let kind = if !file.kind.is_empty() {
        file.kind.as_str()
    } else if !item.kind.is_empty() {
        &item.kind
    } else {
        "registry:file"
    };
    let base = config
        .resolve
        .targets
        .get(kind)
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    let output = if let Some(target) = file.target.as_deref().filter(|s| !s.is_empty())
        && (config.registry.prefer_manifest_target || base.is_none())
    {
        target.to_owned()
    } else {
        let fallback = format!("{}.txt", item.name);
        let source = file
            .path
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&fallback);
        let filename = source
            .trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default();
        if matches!(filename, "" | "." | "..") {
            return Err(Error::validation(format!(
                "Missing output filename for {}. Provide a file target.",
                item.name
            )));
        }
        format!("{}/{filename}", base.unwrap_or("src"))
    };
    let absolute = root.join(output.replace('\\', "/")).clean();
    let relative = pathdiff::diff_paths(&absolute, root).unwrap_or_else(|| absolute.clone());
    if !config.install.allow_outside_project
        && (relative.as_os_str().is_empty() || relative.starts_with("..") || relative.is_absolute())
    {
        return Err(Error::validation(format!(
            "Refusing to write outside project: {}",
            absolute.display()
        )));
    }
    Ok(slashes(&relative))
}

fn resolve(
    root: &Path,
    destinations: &mut IndexSet<PathBuf>,
    name: &str,
    allow_outside: bool,
) -> Result<Location> {
    let location = locate_with(root, name, || Ok(allow_outside))?;
    if location.blocked_by.is_some() {
        return Err(Error::validation(format!(
            "Expected a regular file: {}",
            root.join(name).display()
        )));
    }
    if !destinations.insert(location.resolved.clone()) {
        return Err(Error::validation(format!(
            "Multiple registry files target the same path: {}. Check resolve.targets and file targets.",
            root.join(name).display()
        )));
    }
    Ok(location)
}

pub fn plan<'a>(
    root: &Path,
    config: &Config,
    items: impl IntoIterator<Item = &'a Item>,
    documents: impl IntoIterator<Item = &'a str>,
) -> Result<Vec<Destination<'a>>> {
    let mut files = vec![];
    for item in items {
        item.check_supported()?;
        for file in &item.files {
            files.push((item, file, path(root, config, item, file)?));
        }
    }
    let mut destinations = IndexSet::new();
    let mut writes = Vec::with_capacity(files.len());
    for (item, file, path) in files {
        let location = resolve(
            root,
            &mut destinations,
            &path,
            config.install.allow_outside_project,
        )?;
        writes.push(Destination {
            item,
            file,
            path,
            location,
        });
    }
    for path in documents {
        resolve(root, &mut destinations, path, false)?;
    }
    check_directories(destinations.iter().map(PathBuf::as_path))?;
    Ok(writes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn manifest_targets_mapped_types_and_basenames_share_containment() {
        let cwd = tempfile::tempdir().unwrap();
        let root = cwd.path();
        let item: Item =
            serde_json::from_value(json!({"name":"check","title":"Check","type":"registry:icon"}))
                .unwrap();
        let mut file: File =
            serde_json::from_value(json!({"path":"check.ts","target":"src\\ui\\check.ts"}))
                .unwrap();
        let mut config = Config::default();
        assert_eq!(
            path(root, &config, &item, &file).unwrap(),
            "src/ui/check.ts"
        );
        config.registry.prefer_manifest_target = false;
        assert_eq!(
            path(root, &config, &item, &file).unwrap(),
            "src/components/ui/check.ts"
        );
        file.target = None;
        file.kind = "toString".into();
        assert_eq!(path(root, &config, &item, &file).unwrap(), "src/check.ts");
        file.kind.clear();
        for source in [r"..\..\..\check.tsx", r"icons/nested\check.tsx"] {
            file.path = Some(source.into());
            assert_eq!(
                path(root, &config, &item, &file).unwrap(),
                "src/components/ui/icons/check.tsx"
            );
        }
        for source in [".", "..", "icons/..", r"icons\."] {
            file.path = Some(source.into());
            assert!(
                path(root, &config, &item, &file)
                    .unwrap_err()
                    .message
                    .contains("Missing output filename")
            );
        }
        file.path = Some("check.ts".into());
        for target in ["../outside", r"a\..\..\outside"] {
            config.registry.prefer_manifest_target = true;
            file.target = Some(format!("{target}/check.ts"));
            assert!(path(root, &config, &item, &file).is_err());
            config.registry.prefer_manifest_target = false;
            config
                .resolve
                .targets
                .insert(item.kind.clone(), target.into());
            file.target = Some("inside.ts".into());
            assert!(path(root, &config, &item, &file).is_err());
        }
    }
}
