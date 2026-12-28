//! File questions have stable identifiers, even when skipping a provider
//! invalidates other questions in the same batch.
use super::super::conflicts::{Answer, Resolutions, questions};
use super::super::preview;
use super::super::request::{Kind, Request};
use super::super::scope::Active;
use super::super::session::Session;
use super::contract::{Decision, Selection};
use crate::error::{Error, Result};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Files {
    pending: HashMap<String, (usize, usize)>,
    active: Option<Active>,
    resolutions: Resolutions,
}

impl Files {
    pub fn new(session: &Session, kind: Kind) -> Result<Self> {
        let mut files = Self::default();
        for (i, j) in questions(session) {
            let change = &session.changes[i];
            let id = change.files[j].conflict_id(kind, &change.source, &change.item.name);
            if files.pending.insert(id, (i, j)).is_some() {
                return Err(Error::validation("Ambiguous file conflicts."));
            }
        }
        Ok(files)
    }

    pub fn empty(&self) -> bool {
        self.pending.is_empty()
            || self
                .active
                .as_ref()
                .is_some_and(|active| self.pending.values().all(|&(i, _)| !active.contains(i)))
    }

    fn available(&self, id: &str) -> bool {
        self.pending
            .get(id)
            .is_some_and(|&(i, _)| self.active.as_ref().is_none_or(|a| a.contains(i)))
    }

    fn decide(
        &mut self,
        session: &mut Session,
        kind: Kind,
        id: &str,
        choice: Answer,
    ) -> Result<bool> {
        let Some((i, j)) = self.pending.remove(id) else {
            return Ok(false);
        };
        if self.active.as_ref().is_some_and(|a| !a.contains(i)) {
            return Ok(false);
        }
        if self.resolutions.decide(kind, session, (i, j), choice) {
            if self.active.is_none() {
                self.active = Some(Active::new(&session.changes)?);
            }
            self.active.as_mut().expect("active graph").skip(i);
        }
        Ok(true)
    }

    pub fn restore(
        &mut self,
        session: &mut Session,
        kind: Kind,
        answer: &Decision,
    ) -> Result<bool> {
        self.decide(session, kind, &answer.id, answer.choice)
    }

    pub fn answer(
        &mut self,
        session: &mut Session,
        kind: Kind,
        selection: &Selection,
    ) -> Result<bool> {
        match selection {
            Selection::Single(answer) => self.restore(session, kind, answer),
            Selection::Group { ids, choice } => {
                if ids.is_empty() {
                    return Ok(false);
                }
                let keep = *choice == Answer::Local;
                if keep {
                    // Validate the entire group before a declined dependency
                    // can deactivate another member of this same group.
                    let mut unique = HashSet::new();
                    if !ids.iter().all(|id| unique.insert(id) && self.available(id)) {
                        return Ok(false);
                    }
                }
                for id in ids {
                    if !self.decide(session, kind, id, *choice)? && !keep {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
        }
    }

    pub fn finish(self, session: &mut Session) -> Result<()> {
        if let Some(active) = self.active {
            active.finish(&mut session.changes)?;
        }
        self.resolutions.finish(session);
        Ok(())
    }
}

pub(super) fn remaining(request: &Request<'_>, session: &Session) -> Result<Vec<Value>> {
    questions(session)
        .into_iter()
        .map(|(i, j)| {
            let change = &session.changes[i];
            let f = &change.files[j];
            let id = f.conflict_id(request.kind, &change.source, &change.item.name);
            let mut question =
                json!({"id":id,"component":change.item.name,"source":change.source,"path":f.path});
            if let Some(issue) = f.issue {
                question["issue"] = issue.name().into();
                if let Some(limit) = issue.limit() {
                    question["limit"] = limit.into();
                }
            }
            if request.args.has("diff") {
                question["diff"] = json!(preview::file_diff(&request.args.root, f)?);
            }
            Ok(question)
        })
        .collect()
}
