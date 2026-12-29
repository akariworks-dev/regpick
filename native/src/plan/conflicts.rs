//! Resolve file questions against the current proposal. A change to the set
//! of components invalidates all pending indices. Process a bulk choice in
//! full before rebuilding that set, even when many components disappear.
use super::project::Decision;
use super::request::{Kind, Request};
use super::session::Session;
use crate::error::{Error, Result};
use crate::interaction::FileSelection;
use regpick_policy::{Action, Base};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

pub type Question = (usize, usize);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Answer {
    Local,
    Registry,
    SkipComponent,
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
    ) -> bool {
        let change = &mut session.changes[i];
        let f = &mut change.files[j];
        let id = f.conflict_id(kind, &change.source, &change.item.name);
        session.decisions.push(Decision { id, choice });
        match choice {
            Answer::SkipComponent => true,
            Answer::Local => {
                f.action = Action::Preserve;
                let local = self.0.entry(change.key.clone()).or_default();
                if f.base == Base::Untracked {
                    local.untracked.insert(f.path.clone());
                }
                local.count += 1;
                !change.previous && local.count == change.files.len()
            }
            Answer::Registry => {
                f.action = if f.before.is_some() {
                    Action::Replace
                } else {
                    Action::Create
                };
                false
            }
        }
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
            if self.decide(request.kind, session, (i, j), choice) {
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
        let selection = request
            .args
            .ui()
            .files(request, &session.changes, &pending)?;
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
                answers.apply(
                    request,
                    session,
                    indices.into_iter().map(|i| pending[i]),
                    answer,
                )?;
                pending = questions(session);
            }
            _ => return Err(Error::validation("Invalid group of conflicts.")),
        }
    }
    answers.finish(session);
    Ok(())
}
