//! Translate source availability and text conflicts into the v1 project
//! protocol. Keep terminal vocabulary outside the text algorithm.
use regpick_merge::{Conflict, LineChange};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Issue {
    Untracked,
    Deleted,
    MissingBase,
    Text(Conflict),
}

impl Issue {
    pub fn name(self) -> &'static str {
        match self {
            Self::Untracked => "untracked",
            Self::Deleted => "deleted",
            Self::MissingBase => "missing_base",
            Self::Text(Conflict::Unsupported) => "unsupported",
            Self::Text(Conflict::TooLarge) => "too_large",
            Self::Text(Conflict::Overlap) => "overlap",
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::Untracked => "file was never tracked",
            Self::Deleted => "file was deleted locally",
            Self::MissingBase => "no verified merge base",
            Self::Text(Conflict::Unsupported) => "expected UTF-8 text",
            Self::Text(Conflict::TooLarge) => "merge limit exceeded",
            Self::Text(Conflict::Overlap) => "overlapping edits",
        }
    }

    pub fn guidance(self) -> &'static str {
        match self {
            Self::Untracked => "Check who owns each untracked file before replacing it.",
            Self::Deleted => {
                "Confirm whether the local deletion was intentional before restoring the file."
            }
            Self::MissingBase => {
                "Run regpick doctor --bases and recover the verified originals before merging."
            }
            Self::Text(Conflict::Unsupported) => {
                "Compare the original and incoming files with a tool that supports their encoding."
            }
            Self::Text(Conflict::TooLarge) => "Review files above the merge limit separately.",
            Self::Text(Conflict::Overlap) => {
                "Compare the overlapping edits with --diff and reconcile them manually."
            }
        }
    }
}

#[derive(Debug)]
pub struct Locations {
    pub local: String,
    pub registry: String,
}

fn describe(changes: Option<Vec<LineChange>>) -> String {
    let Some(changes) = changes else {
        return "ambiguous line positions".into();
    };
    let count = changes.len();
    let mut labels = Vec::with_capacity(5);
    for change in changes.into_iter().take(4) {
        let start = change.original.start;
        let end = change.original.end;
        let lines = change.added;
        if start == end {
            let at = if start == 0 {
                "at start".to_owned()
            } else {
                format!("after line {start}")
            };
            let unit = if lines == 1 { "line" } else { "lines" };
            labels.push(format!("inserted {lines} {unit} {at}"));
        } else {
            let verb = if lines == 0 { "deleted" } else { "changed" };
            if start + 1 == end {
                labels.push(format!("{verb} line {end}"));
            } else {
                labels.push(format!("{verb} lines {}–{end}", start + 1));
            }
        }
    }
    if count > 4 {
        labels.push(format!("+{} more", count - 4));
    }
    labels.join(", ")
}

pub fn analyze(
    base: &str,
    local: &str,
    incoming: &str,
    report: bool,
) -> (Result<String, Issue>, Option<Box<Locations>>) {
    let analysis = regpick_merge::analyze(base, local, incoming, report);
    let locations = analysis.locations.map(|positions| {
        Box::new(Locations {
            local: describe(positions.local),
            registry: describe(positions.incoming),
        })
    });
    (analysis.result.map_err(Issue::Text), locations)
}
