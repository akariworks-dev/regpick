//! Resolve file questions against the current proposal. A change to the set
//! of components invalidates all pending indices. Process a bulk choice in
//! full before rebuilding that set, even when many components disappear.
use super::project::Decision;
use super::request::{Kind, Request};
use super::session::Session;
use crate::error::{Error, Result};
use crate::interaction::FileSelection;
use regpick_policy::{Base, FileChoice, resolve_file};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

pub type Question = (usize, usize);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, strum::EnumString, strum::IntoStaticStr)]
#[strum(serialize_all = "kebab-case")]
#[serde(into = "&'static str")]
pub enum Answer {
    Local,
    Registry,
    SkipComponent,
}

impl<'de> Deserialize<'de> for Answer {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        use serde::de::Error as _;
        String::deserialize(d)?.parse().map_err(D::Error::custom)
    }
}

pub(super) fn questions(session: &Session) -> VecDeque<Question> {
    session
        .changes
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, c)| c.changed)
        .flat_map(|(i, c)| {
            c.files
                .iter()
                .enumerate()
                .filter(|(_, f)| f.conflict())
                .map(move |(j, _)| (i, j))
        })
        .collect()
}

#[derive(Default)]
struct Declined {
    count: usize,
    untracked: HashSet<String>,
}

// Storage keys survive pruning and disambiguate registries that share
// component names. Allocate only when a file is actually declined.
#[derive(Default)]
pub(super) struct Resolutions(HashMap<String, Declined>);

impl Resolutions {
    /// Record one decision without changing the order of the candidate list.
    /// The caller decides when to compact the graph after a rejection.
    pub(super) fn decide(
        &mut self,
        kind: Kind,
        session: &mut Session,
        (i, j): Question,
        choice: Answer,
    ) -> Result<bool> {
        let change = &mut session.changes[i];
        let count = self.0.get(&change.key).map_or(0, |local| local.count);
        let total = change.files.len();
        let file = &mut change.files[j];
        let answer = match choice {
            Answer::Local => FileChoice::Local,
            Answer::Registry => FileChoice::Registry,
            Answer::SkipComponent => FileChoice::Skip,
        };
        let resolution = resolve_file(
            answer,
            file.conflict(),
            change.previous,
            file.base == Base::Untracked,
            file.before.is_some(),
            count,
            total,
        )
        .ok_or_else(|| Error::validation("The file conflict is no longer active."))?;
        let id = file.conflict_id(kind, &change.source, &change.item.name);
        session.decisions.push(Decision { id, choice });
        file.action = resolution.action;
        if resolution.declined != count {
            let local = self.0.entry(change.key.clone()).or_default();
            local.count = resolution.declined;
            if resolution.detach {
                local.untracked.insert(file.path.clone());
            }
        }
        Ok(resolution.skip)
    }

    /// Returns true if the indices of other pending questions may have changed.
    fn apply(
        &mut self,
        request: &Request<'_>,
        session: &mut Session,
        selected: impl IntoIterator<Item = Question>,
        choice: Answer,
    ) -> Result<bool> {
        let mut skipped = HashSet::new();
        for (i, j) in selected {
            if self.decide(request.kind, session, (i, j), choice)? {
                skipped.insert(session.changes[i].key.clone());
            }
        }
        if skipped.is_empty() {
            return Ok(false);
        }
        session.prune(request, &skipped)?;
        Ok(true)
    }

    pub(super) fn finish(self, session: &mut Session) {
        if self.0.is_empty() {
            return;
        }
        for c in &mut session.changes {
            if let Some(local) = self.0.get(&c.key) {
                // Skipped paths follow registry order even if a UI answers
                // the questions out of order.
                c.record.skipped_paths.get_or_insert_default().extend(
                    c.files
                        .iter()
                        .filter(|f| local.untracked.contains(&f.path))
                        .map(|f| f.path.clone()),
                );
                c.record
                    .files
                    .retain(|f| !local.untracked.contains(&f.path));
            }
        }
    }
}

pub(super) fn answers(request: &Request<'_>, session: &mut Session) -> Result<()> {
    let mut pending = questions(session);
    let mut answers = Resolutions::default();
    while let Some(&next) = pending.front() {
        let selection =
            request
                .args
                .ui()
                .files(&request.review_context(), &session.changes, &pending)?;
        match selection {
            FileSelection::Single(answer) => {
                pending.pop_front();
                if answers.apply(request, session, [next], answer)? {
                    pending = questions(session);
                }
            }
            FileSelection::Remaining(answer)
                if request.kind == Kind::Add && answer != Answer::SkipComponent =>
            {
                answers.apply(request, session, pending, answer)?;
                break;
            }
            FileSelection::Group(indices, answer)
                if request.kind == Kind::Update
                    && answer != Answer::SkipComponent
                    && !indices.is_empty()
                    && indices.iter().all(|&i| i < pending.len())
                    && indices.windows(2).all(|pair| pair[0] < pair[1]) =>
            {
                let pruned = answers.apply(
                    request,
                    session,
                    indices.iter().map(|&i| pending[i]),
                    answer,
                )?;
                if pruned {
                    pending = questions(session);
                } else if indices.last() == Some(&(indices.len() - 1)) {
                    // Strictly increasing indices ending at k-1 select a prefix.
                    pending.drain(..indices.len());
                } else {
                    // No component moved. Keep the existing order and inspect
                    // only pending conflicts, including for sparse selections.
                    pending.retain(|&(i, j)| session.changes[i].files[j].conflict());
                }
            }
            _ => return Err(Error::validation("Invalid group of conflicts.")),
        }
    }
    answers.finish(session);
    Ok(())
}
