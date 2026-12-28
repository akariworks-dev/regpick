//! Resolve imports against logical destinations, including JS to TypeScript
//! substitutions. The validation path never consults the user's file tree.
mod syntax;
use crate::error::{Error, Result};
use crate::inputs::Inputs;
use crate::paths::{protected, slashes};
use crate::transaction::{Mutation, Target};
use indexmap::IndexSet;
use path_clean::PathClean;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
pub use syntax::{Aliases, rewrite, specifiers};

pub fn is_module(file: &str) -> bool {
    file.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "js" | "jsx"
                | "mjs"
                | "cjs"
                | "mjsx"
                | "cjsx"
                | "ts"
                | "tsx"
                | "mts"
                | "cts"
                | "mtsx"
                | "ctsx"
        )
    })
}

pub fn code(path: &str) -> bool {
    path.ends_with('/') || Path::new(path).extension().is_none() || is_module(path)
}

pub fn relative(file: &str, value: &str) -> Option<String> {
    if !(matches!(value, "." | "..") || value.starts_with("./") || value.starts_with("../"))
        || value.contains(['?', '#', '\\', '\0'])
    {
        return None;
    }
    let directory = matches!(value.rsplit('/').next(), Some("." | ".." | ""));
    let path = Path::new(file).parent()?.join(value).clean();
    let mut target = slashes(&path);
    if directory && !target.ends_with('/') {
        target.push('/');
    }
    Some(target)
}

pub fn candidates(file: &str) -> Vec<String> {
    const EXT: [&str; 9] = [
        ".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".d.ts",
    ];
    if file.ends_with('/') {
        return EXT
            .iter()
            .map(|ext| slashes(&Path::new(file).join(format!("index{ext}")).clean()))
            .collect();
    }
    let mut paths = vec![file.to_owned()];
    if let Some((stem, ext)) = file.rsplit_once('.') {
        let suffixes: &[&str] = match ext {
            "mjs" => &[".mts"],
            "cjs" => &[".cts"],
            "js" | "jsx" => &[".ts", ".tsx", ".jsx"],
            "ts" | "tsx" | "mts" | "cts" | "mtsx" | "ctsx" => return paths,
            _ => &[],
        };
        if !suffixes.is_empty() {
            paths.extend(suffixes.iter().map(|ext| format!("{stem}{ext}")));
            return paths;
        }
    }
    for ext in EXT {
        paths.push(format!("{file}{ext}"));
        paths.push(format!("{file}/index{ext}"));
    }
    paths
}

pub fn missing(component: &str, file: &str, specifier: &str, providers: &IndexSet<&str>) -> Value {
    let mut finding = json!({"component":component,"file":file,"specifier":specifier});
    let (code,message)=match providers.len() {
        0=>("missing_import","No file provides this import. Check the target or declare the missing registry dependency.".to_owned()),
        1=>{
            let dependency=providers[0];
            finding["dependency"]=json!(dependency);
            ("missing_import",format!("Add {dependency} to registryDependencies of {component}."))
        }
        _=>("ambiguous_import",format!("Multiple possible providers: {}.",providers.iter().copied().collect::<Vec<_>>().join(", "))),
    };
    finding["code"] = code.into();
    finding["message"] = message.into();
    finding
}

fn allowed(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path.is_relative()
        && !path.starts_with("..")
        && !protected(path)
        && !path.iter().any(|p| p.eq_ignore_ascii_case(".git"))
}

pub fn verify(
    root: &Path,
    inputs: &mut Inputs,
    targets: &[Target],
    resolve_alias: impl Fn(&str, &str) -> Result<Option<String>>,
) -> Result<()> {
    let writes = targets
        .iter()
        .filter_map(|t| match &t.mutation {
            Mutation::Write(text) if t.resource == "file" => Some((t, text)),
            _ => None,
        })
        .collect::<Vec<_>>();
    let mut available = writes
        .iter()
        .map(|(t, _)| t.path.clone())
        .collect::<HashSet<_>>();
    let physical = writes
        .iter()
        .map(|(t, _)| t.resolved.as_path())
        .collect::<HashSet<_>>();
    let mut inspected = false;
    for (file, text) in writes {
        if !is_module(&file.path)
            || !["require", "from", "import"]
                .iter()
                .any(|s| text.contains(s))
        {
            continue;
        }
        if !inspected {
            inputs.exists(root)?;
            inspected = true;
        }
        for spec in specifiers(text, &file.path)? {
            let path = match relative(&file.path, &spec.value) {
                Some(path) => path,
                None => match resolve_alias(&file.path, &spec.value).map_err(|_| {
                    Error::validation(format!("Cannot resolve imports in {}.", file.path))
                })? {
                    Some(path) => path,
                    None => continue,
                },
            };
            if !code(&path) || !allowed(Path::new(&path)) {
                continue;
            }
            let paths = candidates(&path);
            if paths.iter().any(|p| available.contains(p)) {
                continue;
            }
            let mut found = false;
            for candidate in paths {
                let absolute = root.join(&candidate).clean();
                let exists = inputs.exists(&absolute)?;
                let dest = &inputs.locations[&absolute];
                if (if exists {
                    dest.regular
                } else {
                    physical.contains(dest.resolved.as_path())
                }) && dest.resolved.strip_prefix(root).is_ok_and(allowed)
                {
                    available.insert(candidate);
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(Error::validation(format!(
                    "Missing local import in {}: {}. Check registryDependencies or provide the module in the project before retrying.",
                    file.path,
                    json!(spec.value)
                )));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_folders_and_extensions_are_not_guesses() {
        assert_eq!(relative("lib/a.ts", "..").as_deref(), Some("./"));
        assert_eq!(relative("a.ts", "./kit/").as_deref(), Some("kit/"));
        assert!(!candidates("kit/").contains(&"kit.ts".into()));
        assert_eq!(candidates("kit.mjs"), ["kit.mjs", "kit.mts"]);
        assert!(relative("x.ts", "./kit?url").is_none());
    }
}
