//! Select presentation-only positions. The engine validates them against
//! its pending set before resolving any conflict.
use crate::cli::field;
use crate::error::Result;
use crate::{output, prompt};
use regpick_core::interaction::file_diff;
use regpick_core::interaction::{Change, File};
use regpick_core::interaction::{FileAnswer as Answer, FileIndex as Question, FileSelection};
use regpick_core::interaction::{Kind, Request};
use std::collections::{HashSet, VecDeque};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Choice {
    Diff,
    Single(Answer),
    Remaining(Answer),
    Group,
    Abort,
}

fn choose(kind: Kind, change: &Change, j: usize, count: usize) -> Result<Choice> {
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

pub fn files(
    request: &Request<'_>,
    changes: &[Change],
    pending: &VecDeque<Question>,
) -> Result<FileSelection> {
    let kind = request.kind;
    let (i, j) = pending[0];
    let change = &changes[i];
    loop {
        match choose(kind, change, j, pending.len())? {
            Choice::Diff => show_diff(request, &change.files[j])?,
            Choice::Abort => {
                return Err(prompt::cancelled(if kind == Kind::Add {
                    "Installation cancelled."
                } else {
                    "Update cancelled."
                }));
            }
            Choice::Single(answer) => return Ok(FileSelection::Single(answer)),
            Choice::Remaining(answer) => return Ok(FileSelection::Remaining(answer)),
            Choice::Group => {
                let indices = select_group(changes, pending)?;
                if indices.is_empty() {
                    continue;
                }
                let selected = indices.iter().map(|&i| pending[i]).collect::<Vec<_>>();
                if let Some(answer) = review_group(request, changes, &selected)? {
                    return Ok(FileSelection::Group(indices, answer));
                }
            }
        }
    }
}

fn select_group(changes: &[Change], pending: &VecDeque<Question>) -> Result<Vec<usize>> {
    let choices: Vec<_> = pending
        .iter()
        .map(|&(i, j)| {
            let c = &changes[i];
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
            selected.push(i);
        }
    }
    Ok(selected)
}

fn review_group(
    request: &Request<'_>,
    changes: &[Change],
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
                    let file = &changes[i].files[j];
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

pub(crate) fn show_diff(request: &Request<'_>, file: &File) -> Result<()> {
    let patch = file_diff(&request.args.root, file)?;
    crate::terminal::plan::diff(file, patch.as_deref());
    Ok(())
}
