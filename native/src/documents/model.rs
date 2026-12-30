//! A declaration describes one value. Management and extension fields
//! are lockfile metadata and cannot be supplied by a registry.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Property {
    pub path: String,
    pub pointer: String,
    pub value: Value,
}

pub fn document_path(path: &str, extension: &str) -> bool {
    let Some(stem) = path.strip_suffix(extension) else {
        return false;
    };
    let mut parts = stem.rsplit('/');
    let file = parts.next().unwrap_or_default();
    if extension == ".json"
        && (matches!(
            file,
            "package" | "package-lock" | "npm-shrinkwrap" | "components"
        ) || ["regpick", "tsconfig", "jsconfig"]
            .iter()
            .any(|prefix| file.starts_with(prefix)))
    {
        return false;
    }
    let valid = |s: &str| {
        s.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && s.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
    };
    valid(file) && parts.all(|part| part != "node_modules" && valid(part))
}

impl Property {
    pub fn valid(&self) -> bool {
        document_path(&self.path, ".json")
            && !self.value.is_object()
            && !self.value.is_array()
            && self.pointer.strip_prefix('/').is_some_and(|path| {
                path.split('/').all(|segment| {
                    !matches!(segment, "__proto__" | "constructor" | "prototype")
                        && segment.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
                        && segment
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                })
            })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Owned<T> {
    #[serde(flatten)]
    pub claim: T,
    pub managed: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Variable {
    pub path: String,
    pub selector: String,
    pub name: String,
    pub value: String,
}

impl Variable {
    pub fn valid(&self) -> bool {
        self.path.ends_with(".css")
            && !self.path.contains(['\\', ':'])
            && !self.path.chars().any(|c| c < ' ')
            && !self.path.split('/').any(|p| matches!(p, "" | "." | ".."))
            && matches!(self.selector.as_str(), ":root" | ".dark" | "@theme")
            && self.name.strip_prefix("--").is_some_and(|name| {
                name.starts_with(|c: char| c.is_ascii_alphabetic())
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
            })
            && css_value(&self.value)
    }
}

/// A registry token cannot add declarations, external URLs or arbitrary
/// functions. Keep the bounded grammar independent from the CSS reader.
pub fn css_value(value: &str) -> bool {
    if value.is_empty() || value.len() > 512 || value.trim() != value || value.contains("//") {
        return false;
    }
    let mut depth = 0;
    let mut start = 0;
    for (i, c) in value.bytes().enumerate() {
        if c.is_ascii_alphanumeric() || b"_-".contains(&c) {
            continue;
        }
        match c {
            b'(' => {
                depth += 1;
                if depth > 8
                    || !matches!(
                        value[start..i].to_ascii_lowercase().as_str(),
                        "rgb"
                            | "rgba"
                            | "hsl"
                            | "hsla"
                            | "hwb"
                            | "lab"
                            | "lch"
                            | "oklab"
                            | "oklch"
                            | "color-mix"
                            | "light-dark"
                            | "cubic-bezier"
                            | "steps"
                            | "linear"
                            | "var"
                            | "calc"
                            | "min"
                            | "max"
                            | "clamp"
                    )
                {
                    return false;
                }
            }
            b')' if depth > 0 => depth -= 1,
            c if b".,%# +/".contains(&c) => {}
            _ => return false,
        }
        start = i + 1;
    }
    depth == 0
}

#[derive(Debug, Clone, Copy, Hash, Eq, PartialEq)]
pub enum Field<'a> {
    Json(&'a str),
    Css(&'a str, &'a str),
}

#[derive(Debug, Clone, Copy)]
pub enum Scalar<'a> {
    Json(&'a Value),
    Css(&'a str),
}

impl PartialEq for Scalar<'_> {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Json(a), Self::Json(b)) if a.is_number() && b.is_number() => {
                a.as_f64() == b.as_f64()
            }
            (Self::Json(a), Self::Json(b)) => a == b,
            (Self::Css(a), Self::Css(b)) => a == b,
            _ => false,
        }
    }
}

pub trait Declaration: Clone {
    fn key(&self) -> (&str, Field<'_>);
    fn value(&self) -> Scalar<'_>;
}

impl Declaration for Property {
    fn key(&self) -> (&str, Field<'_>) {
        (&self.path, Field::Json(&self.pointer))
    }
    fn value(&self) -> Scalar<'_> {
        Scalar::Json(&self.value)
    }
}

impl Declaration for Variable {
    fn key(&self) -> (&str, Field<'_>) {
        (&self.path, Field::Css(&self.selector, &self.name))
    }
    fn value(&self) -> Scalar<'_> {
        Scalar::Css(&self.value)
    }
}

/// Preserve project annotations by identity even when claims are reordered.
/// Every proposed member starts unmanaged until the editor reports evidence.
pub fn propose<T: Declaration>(
    prior: &[Owned<T>],
    incoming: &[T],
) -> (bool, Option<Vec<Owned<T>>>) {
    if incoming.is_empty() {
        return (!prior.is_empty(), None);
    }
    let changed = prior.len() != incoming.len()
        || prior
            .iter()
            .zip(incoming)
            .any(|(old, new)| old.claim.key() != new.key() || old.claim.value() != new.value());
    let by_key: HashMap<_, _> = prior
        .iter()
        .map(|old| (old.claim.key(), &old.extra))
        .collect();
    let next = incoming
        .iter()
        .map(|claim| Owned {
            extra: by_key
                .get(&claim.key())
                .copied()
                .cloned()
                .unwrap_or_default(),
            claim: claim.clone(),
            managed: false,
        })
        .collect();
    (changed, Some(next))
}

/// Find parent/child conflicts in time proportional to the total pointer
/// bytes and reported conflicts. Hash each segment, never all byte prefixes.
/// The flat arena also avoids recursive destruction on deep pointers.
pub fn overlaps<'a>(pointers: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut edges = HashMap::new();
    let mut nodes = vec![(0, false)];
    let mut ends = Vec::new();
    for pointer in pointers {
        let mut current = 0;
        for segment in pointer.split('/').skip(1) {
            current = *edges.entry((current, segment)).or_insert_with(|| {
                nodes.push((current, false));
                nodes.len() - 1
            });
        }
        nodes[current].1 = true;
        ends.push((pointer, current));
    }
    let mut errors = Vec::new();
    for (pointer, mut id) in ends {
        while id != 0 {
            id = nodes[id].0;
            if nodes[id].1 {
                errors.push(pointer);
            }
        }
    }
    errors
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_all_ancestors_even_with_deep_or_reordered_paths() {
        let deep = "/x".repeat(30000);
        assert_eq!(
            overlaps(["/a/b/c", "/a/b", "/a", "/ab/c", "/b"]),
            ["/a/b/c", "/a/b/c", "/a/b"]
        );
        assert_eq!(overlaps([deep.as_str(), "/x"]), [deep.as_str()]);
    }

    #[test]
    fn restricts_functions_and_declarations() {
        for s in [
            "#abcdef",
            "RGB(12 13 14 / 0.7)",
            "var(--c)",
            "calc(1rem + max(2%, 5px))",
        ] {
            assert!(css_value(s), "{s}");
        }
        for s in [
            "",
            "custom(1)",
            "calc())",
            "url(x)",
            "var(--c);color:red",
            "red/* */",
            " 3",
            "a//b",
            "é",
        ] {
            assert!(!css_value(s), "{s}");
        }
    }
    #[test]
    fn preserve_member_extensions_without_inheriting_consent() {
        let value = serde_json::json!({"path":"meta.json","pointer":"/x","value":2,"managed":true,"note":{"keep":true}});
        let old: Owned<Property> = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::json!(old), value);
        let (changed, next) = propose(std::slice::from_ref(&old), std::slice::from_ref(&old.claim));
        assert!(!changed);
        let next = next.unwrap();
        assert_eq!(next[0].extra, old.extra);
        assert!(!next[0].managed);
    }
}
