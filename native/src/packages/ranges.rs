//! npm range intersection. Intersect *all* alternatives incrementally.
//! In particular an exact prerelease can only survive if both branches
//! explicitly opt into the same release tuple. The order of alternatives
//! matters to the CLI and to approval hashes.
use indexmap::IndexSet;
use nodejs_semver::{Identifier, MAX_SAFE_INTEGER, Version};
use std::fmt;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct Bound {
    version: Version,
    inclusive: bool,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Hash)]
struct Interval {
    lower: Option<Bound>,
    upper: Option<Bound>,
}

fn base(version: &Version) -> [u64; 3] {
    [version.major(), version.minor(), version.patch()]
}

fn version([major, minor, patch]: [u64; 3], zero: bool) -> Version {
    let pre = if zero {
        vec![Identifier::Numeric(0)]
    } else {
        vec![]
    };
    Version::new(major, minor, patch, pre, vec![])
}

fn next(mut tuple: [u64; 3], index: usize, zero: bool) -> Option<Version> {
    tuple[index] = tuple[index]
        .checked_add(1)
        .filter(|v| *v <= MAX_SAFE_INTEGER)?;
    tuple[index + 1..].fill(0);
    Some(version(tuple, zero))
}

/// Parse one comparator's version strictly. The permissive range parser
/// drops unrecognized tokens, which could widen package-manager specs.
fn partial(raw: &str) -> Option<(Version, usize)> {
    let raw = raw.strip_prefix('v').unwrap_or(raw);
    let mut tuple = [0; 3];
    let mut count = 0;
    for (i, s) in raw.split(['-', '+']).next()?.split('.').enumerate() {
        if i >= 3 {
            return None;
        }
        if matches!(s, "*" | "x" | "X") {
            continue;
        }
        if i != count
            || (s.starts_with('0') && s.len() > 1)
            || !s.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        tuple[i] = s.parse().ok().filter(|v| *v <= MAX_SAFE_INTEGER)?;
        count += 1;
    }
    let full = if count == 3 {
        let v = Version::parse(raw).ok()?;
        Version::new(
            v.major(),
            v.minor(),
            v.patch(),
            v.pre_release().to_vec(),
            vec![],
        )
    } else {
        if raw.contains(['-', '+']) {
            return None;
        }
        version(tuple, false)
    };
    Some((full, count))
}

impl Interval {
    fn lower(&mut self, version: Version, inclusive: bool) {
        if self
            .lower
            .as_ref()
            .is_none_or(|b| version > b.version || (version == b.version && !inclusive))
        {
            self.lower = Some(Bound { version, inclusive });
        }
    }

    fn upper(&mut self, version: Version, inclusive: bool) {
        if self
            .upper
            .as_ref()
            .is_none_or(|b| version < b.version || (version == b.version && !inclusive))
        {
            self.upper = Some(Bound { version, inclusive });
        }
    }

    fn comparator(&mut self, operator: &str, value: &str) -> Option<()> {
        let (v, count) = partial(value)?;
        let triple = base(&v);
        if count == 0 {
            if matches!(operator, "<" | ">") {
                self.upper(version([0; 3], true), false);
            }
            return Some(());
        }
        match operator {
            "~" | "~>" | "^" => {
                let index = if operator == "^" {
                    triple
                        .iter()
                        .take(count)
                        .position(|n| *n != 0)
                        .unwrap_or(count - 1)
                } else {
                    (count - 1).min(1)
                };
                self.lower(v, true);
                self.upper(next(triple, index, true)?, false);
            }
            ">" if count < 3 => self.lower(next(triple, count - 1, false)?, true),
            "<=" if count < 3 => self.upper(next(triple, count - 1, true)?, false),
            "<" if count < 3 => self.upper(version(triple, true), false),
            ">=" | ">" => self.lower(v, operator == ">="),
            "<=" | "<" => self.upper(v, operator == "<="),
            "=" | "" => {
                self.lower(v.clone(), true);
                if count < 3 {
                    self.upper(next(triple, count - 1, true)?, false);
                } else {
                    self.upper(v, true);
                }
            }
            _ => return None,
        }
        Some(())
    }

    fn parse(branch: &str) -> Option<Self> {
        let mut range = Self::default();
        let words = branch.split_whitespace().collect::<Vec<_>>();
        if let [left, "-", right] = words.as_slice() {
            range.comparator(">=", left)?;
            range.comparator("<=", right)?;
        } else {
            let mut words = words.into_iter();
            while let Some(word) = words.next() {
                let op = [">=", "<=", "~>", ">", "<", "=", "^", "~"]
                    .into_iter()
                    .find(|op| word.starts_with(op))
                    .unwrap_or("");
                let rest = &word[op.len()..];
                range.comparator(op, if rest.is_empty() { words.next()? } else { rest })?;
            }
        }
        if range
            .lower
            .as_ref()
            .is_some_and(|b| b.inclusive && b.version == version([0; 3], false))
            && range.upper.as_ref() != range.lower.as_ref()
        {
            range.lower = None;
        }
        Some(range)
    }

    fn allows_pre(&self, v: &Version) -> bool {
        [&self.lower, &self.upper]
            .into_iter()
            .flatten()
            .any(|b| b.version.is_prerelease() && base(&b.version) == base(v))
    }

    fn contains(&self, v: &Version) -> bool {
        self.lower
            .as_ref()
            .is_none_or(|b| v > &b.version || (v == &b.version && b.inclusive))
            && self
                .upper
                .as_ref()
                .is_none_or(|b| v < &b.version || (v == &b.version && b.inclusive))
            && (!v.is_prerelease() || self.allows_pre(v))
    }

    fn nonempty(&self) -> bool {
        let first = match &self.lower {
            None => Some(version([0; 3], false)),
            Some(b) if b.inclusive => Some(b.version.clone()),
            Some(b) if b.version.is_prerelease() => {
                let mut v = b.version.clone().into_parts();
                v.pre_release.push(Identifier::Numeric(0));
                Some(Version::new(
                    v.major,
                    v.minor,
                    v.patch,
                    v.pre_release,
                    vec![],
                ))
            }
            Some(b) => next(base(&b.version), 2, false),
        };
        first.is_some_and(|v| self.contains(&v))
            || self.upper.as_ref().is_some_and(|b| {
                b.version.is_prerelease() && self.contains(&version(base(&b.version), true))
            })
    }

    fn intersect(&self, other: &Self) -> Option<Self> {
        let mut result = Self::default();
        for (a, b) in [(self, other), (other, self)] {
            if let Some(bound) = &a.lower {
                if bound.version.is_prerelease() && !b.allows_pre(&bound.version) {
                    result.lower(version(base(&bound.version), false), true);
                } else {
                    result.lower(bound.version.clone(), bound.inclusive);
                }
            }
            if let Some(bound) = &a.upper {
                if bound.version.is_prerelease() && !b.allows_pre(&bound.version) {
                    result.upper(version(base(&bound.version), true), false);
                } else {
                    result.upper(bound.version.clone(), bound.inclusive);
                }
            }
        }
        result.nonempty().then_some(result)
    }
}

impl fmt::Display for Interval {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(b) = &self.lower {
            if self.upper.as_ref() == Some(b) {
                return write!(f, "{}", b.version);
            }
            write!(f, "{}{}", if b.inclusive { ">=" } else { ">" }, b.version)?;
        }
        if let Some(b) = &self.upper {
            if self.lower.is_some() {
                write!(f, " ")?;
            }
            write!(f, "{}{}", if b.inclusive { "<=" } else { "<" }, b.version)?;
        } else if self.lower.is_none() {
            write!(f, "*")?;
        }
        Ok(())
    }
}

fn parse(s: &str) -> Option<IndexSet<Interval>> {
    let mut set = s
        .split("||")
        .map(Interval::parse)
        .collect::<Option<IndexSet<_>>>()?;
    set.retain(Interval::nonempty);
    if set.contains(&Interval::default()) {
        set.retain(|i| *i == Interval::default());
    }
    Some(set)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    Incompatible,
    Ambiguous,
    Unverified,
}

pub fn resolve<'a>(
    mut versions: IndexSet<&'a str>,
    declared: Option<&'a str>,
) -> Result<Option<String>, Reason> {
    if versions.is_empty() {
        return Ok(None);
    }
    if let Some(version) = declared {
        versions.insert(version);
    }
    let mut normalized = Vec::new();
    let mut opaque = None;
    for &version in &versions {
        if let Some(branches) = parse(version) {
            normalized.push((version, branches));
        } else {
            opaque = Some(version);
        }
    }
    let mut common = normalized
        .first()
        .map(|(_, set)| set.clone())
        .unwrap_or_default();
    for (_, range) in normalized.iter().skip(1) {
        common = common
            .iter()
            .flat_map(|left| range.iter().filter_map(|right| left.intersect(right)))
            .collect();
        if common.is_empty() {
            break;
        }
    }
    if common.is_empty() && !normalized.is_empty() {
        return Err(Reason::Incompatible);
    }
    if let Some(version) = opaque {
        return match (versions.len(), declared) {
            (1, _) => Ok(Some(version.into())),
            (_, None) => Err(Reason::Ambiguous),
            _ => Err(Reason::Unverified),
        };
    }
    if let Some((raw, _)) = normalized
        .iter()
        .find(|(_, set)| set.iter().eq(common.iter()))
    {
        return Ok(Some((*raw).to_owned()));
    }
    Ok(Some(
        common
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(" || "),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn combine(versions: &[&str]) -> Result<Option<String>, Reason> {
        resolve(versions.iter().copied().collect(), None)
    }
    #[test]
    fn rejects_empty_ranges_and_nontransitive_overlap() {
        for values in [
            &["1 || 2", "2 || 3", "1 || 3"][..],
            &["^1", ">=2.0.0"],
            &[">1.0.0 <1.0.1"],
            &["^1.0.0", "1.2.3-beta.1"],
            &["*", ">=1.2.0-alpha <1.2.0"],
            &[">=1.2.0-alpha <1.2.0", "<1.2.0-beta", ">1.2.0-beta"],
        ] {
            assert_eq!(combine(values), Err(Reason::Incompatible), "{values:?}");
        }
        assert_eq!(
            combine(&[">=1 <4", ">=2 <5"]),
            Ok(Some(">=2.0.0 <4.0.0-0".into()))
        );
        assert_eq!(combine(&["^18 || ^19", "~18.3"]), Ok(Some("~18.3".into())));
    }

    #[test]
    fn prereleases_require_consent_from_both_branches() {
        let inputs = [
            "*",
            "^1",
            "1.2 - 1.3",
            "<1.2.0",
            ">=1.2.0-alpha",
            ">1.1.9 <1.1.10-beta",
            ">=1.2.0-alpha <1.2.0 || ^2",
            "<1.2.0-beta",
            "1.2.0-alpha",
            "~1.2.0-beta",
            "1 || 3",
        ];
        let samples = [
            "0.0.0",
            "1.1.9",
            "1.1.10-0",
            "1.1.10-alpha",
            "1.2.0-0",
            "1.2.0-alpha",
            "1.2.0-alpha.1",
            "1.2.0-beta",
            "1.2.0",
            "1.2.1",
            "1.3.0",
            "1.4.0",
            "2.0.0",
            "3.0.0",
        ];
        let fits = |s: &str, v: &Version| parse(s).unwrap().iter().any(|i| i.contains(v));
        for a in inputs {
            for b in inputs {
                let result = combine(&[a, b]).ok().flatten();
                for text in samples {
                    let v = Version::parse(text).unwrap();
                    assert_eq!(
                        result.as_ref().is_some_and(|s| fits(s, &v)),
                        fits(a, &v) && fits(b, &v),
                        "{a} {b} {text}"
                    );
                }
            }
        }
    }
}
