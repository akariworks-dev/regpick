//! Resolve file questions against the current proposal. A change to the set
//! of components invalidates all pending indices. Process a bulk choice in
//! full before rebuilding that set, even when many components disappear.
use super::preview;
use super::request::{Kind, Request};
use super::session::Session;
use crate::cli::field;
use crate::error::Result;
use crate::{output, prompt};
use regpick_policy::{Action, Base};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet, VecDeque};

type Question = (usize, usize);

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Answer {
    Local,
    Registry,
    SkipComponent,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Choice {
    Diff,
    Single(Answer),
    Remaining(Answer),
    Group,
    Abort,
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

fn choose(kind: Kind, change: &super::change::Change, j: usize, count: usize) -> Result<Choice> {
    let f = &change.files[j];
    let (keep, replace) = if f.has_overlap() {
        (
            "Leave this path untouched and mark the update as handled",
            "Replace the entire file, including local edits",
        )
    } else {
        ("Leave this path untouched", "Write this file")
    };
    let mut options = vec![
        (Choice::Diff, "Show diff", ""),
        (Choice::Single(Answer::Local), "Keep local changes", keep),
        (
            Choice::Single(Answer::Registry),
            "Accept registry version",
            replace,
        ),
    ];
    let remaining;
    if count > 1 {
        if kind == Kind::Add {
            options.extend([
                (
                    Choice::Remaining(Answer::Local),
                    "Keep all remaining local files",
                    "",
                ),
                (
                    Choice::Remaining(Answer::Registry),
                    "Accept all remaining registry files",
                    "",
                ),
            ]);
        } else {
            remaining = format!("Choose from {} unresolved files", count);
            options.push((Choice::Group, "Review several files", &remaining));
        }
    }
    options.extend([
        (
            Choice::Single(Answer::SkipComponent),
            "Skip component",
            "Also skip components that require it",
        ),
        (
            Choice::Abort,
            "Abort",
            if kind == Kind::Add {
                "Cancel installation"
            } else {
                "Cancel the entire update"
            },
        ),
    ]);
    let title = format!(
        "Conflict in {} ({} from {})",
        f.description(),
        change.item.name,
        change.source
    );
    prompt::select(&title, &options)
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
        session.decisions.push(json!({"id":id,"choice":choice}));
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
        kind: Kind,
        session: &mut Session,
        selected: impl IntoIterator<Item = Question>,
        choice: Answer,
    ) -> Result<bool> {
        let mut skipped = HashSet::new();
        for (i, j) in selected {
            if self.decide(kind, session, (i, j), choice) {
                skipped.insert(session.changes[i].key.clone());
            }
        }
        if skipped.is_empty() {
            return Ok(false);
        }
        session.prune(kind, &skipped)?;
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
    let kind = request.kind;
    let mut pending = questions(session);
    let mut answers = Resolutions::default();
    while let Some(&(i, j)) = pending.front() {
        let change = &session.changes[i];
        match choose(kind, change, j, pending.len())? {
            Choice::Diff => show_diff(request, &change.files[j])?,
            Choice::Abort => {
                return Err(prompt::cancelled(if kind == Kind::Add {
                    "Installation cancelled."
                } else {
                    "Update cancelled."
                }));
            }
            Choice::Single(answer) => {
                pending.pop_front();
                if answers.apply(kind, session, [(i, j)], answer)? {
                    pending = questions(session);
                }
            }
            Choice::Remaining(answer) => {
                answers.apply(kind, session, pending, answer)?;
                break;
            }
            Choice::Group => {
                let selected = select_group(session, &pending)?;
                if selected.is_empty() {
                    continue;
                }
                if let Some(answer) = review_group(request, session, &selected)? {
                    answers.apply(kind, session, selected, answer)?;
                    pending = questions(session);
                }
            }
        }
    }
    answers.finish(session);
    Ok(())
}

fn select_group(session: &Session, pending: &VecDeque<Question>) -> Result<Vec<Question>> {
    let choices: Vec<_> = pending
        .iter()
        .map(|&(i, j)| {
            let c = &session.changes[i];
            (
                c.files[j].description(),
                format!("{} from {}", c.item.name, c.source),
            )
        })
        .collect();
    let picks = prompt::multiselect(
        "Select conflicts to review together (empty selection goes back)",
        false,
        choices
            .iter()
            .map(|(name, hint)| (name.as_str(), hint.as_str())),
    )?;
    let picked = HashSet::<_>::from_iter(picks);
    let mut selected = Vec::with_capacity(picked.len());
    for (i, (name, owner)) in choices.iter().enumerate() {
        if picked.contains(&i) {
            output::line!("{} ({})", field(name), field(owner));
            selected.push(pending[i]);
        }
    }
    Ok(selected)
}

fn review_group(
    request: &Request<'_>,
    session: &Session,
    selected: &[Question],
) -> Result<Option<Answer>> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Review {
        Diff,
        Local,
        Registry,
        Back,
        Abort,
    }
    let count = selected.len();
    loop {
        match prompt::select(
            &format!("Review selected conflicts ({count})"),
            &[
                (Review::Diff, "Show selected diffs", ""),
                (
                    Review::Local,
                    "Keep local changes for selected files",
                    "Keep each whole file",
                ),
                (
                    Review::Registry,
                    "Accept registry versions for selected files",
                    "Replace each whole file",
                ),
                (Review::Back, "Back to individual review", ""),
                (Review::Abort, "Abort update", ""),
            ],
        )? {
            Review::Diff => {
                for &(i, j) in selected {
                    let file = &session.changes[i].files[j];
                    output::line!("{}", field(&file.description()));
                    show_diff(request, file)?;
                }
            }
            Review::Back => return Ok(None),
            Review::Registry => {
                let yes = prompt::confirm(
                    &format!(
                        "Replace local changes in the selected files ({count}) with registry versions?"
                    ),
                    false,
                )?;
                return Ok(yes.then_some(Answer::Registry));
            }
            Review::Local => return Ok(Some(Answer::Local)),
            Review::Abort => return Err(prompt::cancelled("Update cancelled.")),
        }
    }
}

pub(super) fn show_diff(request: &Request<'_>, file: &super::change::File) -> Result<()> {
    let patch = preview::file_diff(&request.args.root, file)?;
    super::render::diff(file, patch.as_deref());
    Ok(())
}
