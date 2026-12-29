//! Collect both sides before looking at any document. Changed owners set
//! the scope. Unselected owners still constrain every shared value.
use super::model::{Declaration, Field, Owned, Scalar};
use crate::config::Install;
use crate::error::{Error, Result};
use crate::selection::SHADCN;
use crate::state::{Record, State};
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;

#[derive(Clone, Copy)]
pub enum Review<'a> {
    Resolved(&'a super::Answers),
    Strict,
    Conflicts,
    Interactive(&'a dyn crate::interaction::Interaction),
}

#[derive(Clone, Copy)]
pub enum Scope<'a> {
    Inspect,
    Remove(&'a IndexSet<String>),
    Install {
        changed: &'a IndexSet<String>,
        access: &'a Install,
        review: Review<'a>,
    },
}

impl<'a> Scope<'a> {
    pub fn review(self) -> Review<'a> {
        if let Scope::Install { review, .. } = self {
            review
        } else {
            Review::Strict
        }
    }

    pub fn affected(self, owner: &str) -> bool {
        match self {
            Scope::Inspect => true,
            Scope::Remove(changed) | Scope::Install { changed, .. } => changed.contains(owner),
        }
    }
}

pub struct Claim<'a> {
    pub owner: &'a str,
    pub(super) source: Option<&'a str>,
    pub value: Scalar<'a>,
    pub managed: bool,
    pub record: usize,
    pub slot: usize,
}

#[derive(Default)]
pub struct Member<'a> {
    pub previous: Vec<Claim<'a>>,
    pub proposed: Vec<Claim<'a>>,
    pub affected: bool,
    pub disagreement: bool,
    pub added: bool,
}

impl Field<'_> {
    pub fn key(self) -> String {
        match self {
            Self::Css(s, n) => format!("{s} {n}"),
            Self::Json(p) => p.to_owned(),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Css(..) => "cssVars",
            Self::Json(_) => "jsonProperties",
        }
    }
}

impl Member<'_> {
    pub fn owners(&self) -> Vec<&str> {
        let mut keys = self.proposed.iter().map(|c| c.owner).collect::<Vec<_>>();
        keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        keys
    }
    pub(super) fn check(&mut self, path: &str, field: Field<'_>, review: Review<'_>) -> Result<()> {
        let mut prior = HashSet::new();
        let mut proposed = HashSet::new();
        for (old, claims) in [(true, &self.previous), (false, &self.proposed)] {
            let Some(first) = claims.first() else {
                continue;
            };
            let mut conflict = false;
            for claim in claims {
                let owner = claim.owner;
                if !old && !prior.contains(owner) {
                    self.added = true;
                }
                let unique = if old {
                    prior.insert(owner)
                } else {
                    proposed.insert(owner)
                };
                if !unique {
                    return Err(Error::validation(format!(
                        "Duplicate {} claim for {} in {owner} ({path}).",
                        field.label(),
                        field.key()
                    )));
                }
                if !old && claim.value != first.value && !matches!(review, Review::Strict) {
                    self.disagreement = true;
                } else if claim.value != first.value || (old && claim.managed != first.managed) {
                    conflict = true;
                }
            }
            if conflict {
                let owners = claims
                    .iter()
                    .map(|c| c.owner)
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(Error::validation(format!(
                    "Conflicting {} requirements for {path} {} ({owners}). Review all owners together.",
                    field.label(),
                    field.key()
                )));
            }
        }
        Ok(())
    }
}

pub type Fields<'a> = IndexMap<Field<'a>, Member<'a>>;
pub type Groups<'a> = IndexMap<&'a str, Fields<'a>>;

struct Owner<'a> {
    key: &'a str,
    record: &'a Record,
    index: usize,
    previous: bool,
    affected: bool,
}

impl<'a> Owner<'a> {
    fn add<T: Declaration>(&self, groups: &mut Groups<'a>, members: &'a [Owned<T>]) {
        for (slot, member) in members.iter().enumerate() {
            let (path, key) = member.claim.key();
            let entry = groups.entry(path).or_default().entry(key).or_default();
            entry.affected |= self.affected;
            let claims = if self.previous {
                &mut entry.previous
            } else {
                &mut entry.proposed
            };
            claims.push(Claim {
                owner: self.key,
                source: self.record.source.as_deref(),
                slot,
                record: self.index,
                value: member.claim.value(),
                managed: member.managed,
            });
        }
    }
}

pub fn groups<'a>(old: &'a State, next: &'a State, scope: Scope<'_>) -> Result<Groups<'a>> {
    let mut css = Groups::new();
    let mut json = Groups::new();
    for (previous, state) in [(true, old), (false, next)] {
        for (index, (key, record)) in state.components.iter().enumerate() {
            if !record.has_members() {
                continue;
            }
            let affected = scope.affected(key);
            if !previous && matches!(scope, Scope::Remove(_)) && affected {
                continue;
            }
            let owner = Owner {
                key,
                record,
                index,
                previous,
                affected,
            };
            owner.add(&mut css, record.variables());
            owner.add(&mut json, record.properties());
        }
    }
    if let Scope::Install { access, .. } = scope {
        for (kind, groups, paths) in [
            ("css", &css, &access.css_targets),
            ("json", &json, &access.json_targets),
        ] {
            let allowed: HashSet<_> = paths.iter().flatten().map(String::as_str).collect();
            for (&path, fields) in groups {
                if allowed.contains(path) {
                    continue;
                }
                for m in fields.values().filter(|m| m.affected) {
                    if kind == "css"
                        && m.previous
                            .iter()
                            .chain(&m.proposed)
                            .all(|c| c.source == Some(SHADCN))
                    {
                        continue;
                    }
                    return Err(Error::validation(format!(
                        "Review {path} before adding it to install.{kind}Targets in the project configuration."
                    )));
                }
            }
        }
    }
    css.extend(json);
    for (path, fields) in &mut css {
        for (&key, member) in fields.iter_mut() {
            member.check(path, key, scope.review())?;
        }
        // A scalar cannot simultaneously be a parent, even in a transfer.
        let pointers = fields.keys().filter_map(|field| match field {
            Field::Json(p) => Some(*p),
            Field::Css(..) => None,
        });
        if let Some(pointer) = super::model::overlaps(pointers).first() {
            return Err(Error::validation(format!(
                "Overlapping jsonProperties at {path} {pointer}."
            )));
        }
        fields.retain(|_, m| m.affected);
    }
    css.retain(|_, fields| !fields.is_empty());
    Ok(css)
}
