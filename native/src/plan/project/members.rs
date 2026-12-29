//! Resolve one set of owners at a time. File decisions survive an owner
//! skip, but every earlier document choice has to be reconsidered.
use super::super::conflicts::Answer;
use super::super::installation::Prepared;
use super::super::session::Session;
use super::contract::{Decision, Selection};
use crate::documents::{Answers, Question, Resolution};
use crate::error::{Error, Result};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Default)]
pub(super) struct Members {
    questions: Option<Pending>,
    pub answers: Answers,
}

struct Pending {
    entries: Vec<Option<Question>>,
    ids: HashMap<String, usize>,
    owners: HashMap<String, (usize, usize)>,
}

impl Pending {
    fn new(questions: Vec<Question>) -> Self {
        let mut ids = HashMap::with_capacity(questions.len());
        let mut owners = HashMap::new();
        for (i, q) in questions.iter().enumerate() {
            ids.insert(q.id.clone(), i);
            for (j, owner) in q.owners.iter().enumerate() {
                owners.insert(owner.id.clone(), (i, j));
            }
        }
        Self {
            entries: questions.into_iter().map(Some).collect(),
            ids,
            owners,
        }
    }

    fn owner(&self, id: &str) -> Option<&str> {
        let &(i, j) = self.owners.get(id)?;
        Some(&self.entries[i].as_ref()?.owners[j].owner)
    }
}

enum Applied {
    Yes,
    Unknown,
    Disallowed,
}

impl Members {
    pub fn load(&mut self, root: &Path, session: &Session) -> Result<()> {
        if self.questions.is_none() {
            self.questions = Some(Pending::new(Prepared::questions(root, session)?));
        }
        Ok(())
    }

    pub fn remaining(&self) -> Vec<&Question> {
        self.questions
            .iter()
            .flat_map(|q| q.entries.iter().flatten())
            .collect()
    }

    fn decide(&mut self, session: &mut Session, id: &str, choice: Answer) -> Result<Applied> {
        let Some(pending) = self.questions.as_mut() else {
            return Ok(Applied::Unknown);
        };
        if choice == Answer::SkipComponent {
            let Some(owner) = pending.owner(id) else {
                return Ok(Applied::Unknown);
            };
            let removed = session.remove_skipped(&HashSet::from([owner.to_owned()]))?;
            if removed.is_empty() {
                return Ok(Applied::Unknown);
            }
            self.questions = None;
            self.answers.clear();
        } else {
            let Some(&i) = pending.ids.get(id) else {
                return Ok(Applied::Unknown);
            };
            let Some(q) = pending.entries[i].as_ref() else {
                return Ok(Applied::Unknown);
            };
            let resolution = match choice {
                Answer::Registry if q.allow_registry => Resolution::Registry,
                Answer::Local if q.allow_local => Resolution::Local,
                _ => return Ok(Applied::Disallowed),
            };
            pending.entries[i] = None;
            self.answers.insert(id.into(), resolution);
        }
        session.decisions.push(Decision {
            id: id.to_owned(),
            choice,
        });
        Ok(Applied::Yes)
    }

    pub fn restore(
        &mut self,
        root: &Path,
        session: &mut Session,
        decisions: &[Decision],
    ) -> Result<bool> {
        for d in decisions {
            self.load(root, session)?;
            if !matches!(self.decide(session, &d.id, d.choice)?, Applied::Yes) {
                return Ok(false);
            }
        }
        self.load(root, session)?;
        Ok(true)
    }

    pub fn answer(&mut self, session: &mut Session, selection: &Selection) -> Result<()> {
        let (ids, choice) = match selection {
            Selection::Single(d) => (std::slice::from_ref(&d.id), d.choice),
            Selection::Group { ids, choice } => (ids.as_slice(), *choice),
        };
        if ids.is_empty() {
            return Err(super::inactive());
        }
        for id in ids {
            match self.decide(session, id, choice)? {
                Applied::Yes => (),
                Applied::Unknown => return Err(super::inactive()),
                Applied::Disallowed => {
                    return Err(Error::validation("Unavailable document conflict answer."));
                }
            }
        }
        Ok(())
    }
}
