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

enum Key {
    Member(usize),
    Skip(usize, usize),
}

struct Pending {
    entries: Vec<Option<Question>>,
    ids: HashMap<String, Key>,
}

impl Pending {
    fn new(questions: Vec<Question>) -> Result<Self> {
        // A decision names either a question or one owner of a question.
        // Never allow one ID to confer both capabilities.
        let mut ids = HashMap::with_capacity(questions.len());
        let mut insert = |id: &str, key: Key| -> Result<()> {
            if ids.insert(id.to_owned(), key).is_some() {
                return Err(Error::validation("Ambiguous document conflicts."));
            }
            Ok(())
        };
        for (i, q) in questions.iter().enumerate() {
            insert(&q.id, Key::Member(i))?;
            for (j, owner) in q.owners.iter().enumerate() {
                insert(&owner.id, Key::Skip(i, j))?;
            }
        }
        Ok(Self {
            entries: questions.into_iter().map(Some).collect(),
            ids,
        })
    }

    fn owner(&self, id: &str) -> Option<&str> {
        let &Key::Skip(i, j) = self.ids.get(id)? else {
            return None;
        };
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
            self.questions = Some(Pending::new(Prepared::questions(root, session)?)?);
        }
        Ok(())
    }

    pub fn remaining(&self) -> impl Iterator<Item = &Question> {
        self.questions
            .iter()
            .flat_map(|q| q.entries.iter().flatten())
    }

    pub fn take_remaining(&mut self) -> Vec<Question> {
        self.questions
            .take()
            .into_iter()
            .flat_map(|q| q.entries.into_iter().flatten())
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
            let Some(&Key::Member(i)) = pending.ids.get(id) else {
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ambiguous_document_ids_never_select_a_winner() {
        use crate::questions::{DocumentConflict, Member, Reason};
        let question = || Question {
            id: "shared".into(),
            conflict: DocumentConflict {
                path: "tokens.json".into(),
                owners: vec!["theme".into()],
                reason: Reason::Modified,
                member: Member::JsonProperty {
                    pointer: "/accent".into(),
                },
            },
            allow_local: true,
            allow_registry: true,
            owners: Vec::new(),
        };
        assert!(Pending::new(vec![question(), question()]).is_err());
    }
}
