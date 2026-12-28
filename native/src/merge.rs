//! Translate source availability and text conflicts into the v1 project
//! protocol. Keep terminal vocabulary outside the text algorithm.
use crate::cli::count;
use regpick_merge::{Blocker, Conflict, LineChange, Review, Span};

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
            // Preserve the v1 discriminator and the identity of legacy decisions.
            Self::Text(Conflict::TooLarge | Conflict::TooComplex) => "too_large",
            Self::Text(Conflict::Overlap) => "overlap",
        }
    }

    pub fn limit(self) -> Option<&'static str> {
        match self {
            Self::Text(Conflict::TooLarge) => Some("size"),
            Self::Text(Conflict::TooComplex) => Some("complexity"),
            _ => None,
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::Untracked => "file was never tracked",
            Self::Deleted => "file was deleted locally",
            Self::MissingBase => "no verified merge base",
            Self::Text(Conflict::Unsupported) => "expected UTF-8 text",
            Self::Text(Conflict::TooLarge) => "merge size limit exceeded",
            Self::Text(Conflict::TooComplex) => "merge edit limit exceeded",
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
            Self::Text(Conflict::TooComplex) => "Review extensive edits separately.",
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
    pub review: Option<ReviewLabel>,
}

#[derive(Debug)]
pub struct ReviewLabel {
    pub reason: &'static str,
    pub detail: String,
}

fn label(kind: Blocker) -> &'static str {
    match kind {
        Blocker::Overlap => "Overlap",
        Blocker::Adjacent => "Adjacent edits",
        Blocker::Insertion => "Same insertion point",
        Blocker::Ambiguous => "Ambiguous alignment",
    }
}

fn position(span: &Span) -> String {
    match span {
        None => "position unclear".into(),
        Some(s) if s.start == s.end => format!("deletion {}", boundary(s.start)),
        Some(s) => line_range(s.start, s.end),
    }
}

fn boundary(start: usize) -> String {
    if start == 0 {
        "at start".into()
    } else {
        format!("after line {start}")
    }
}

fn line_range(start: usize, end: usize) -> String {
    if start + 1 == end {
        format!("line {end}")
    } else {
        format!("lines {}–{end}", start + 1)
    }
}

const LIMIT: usize = 4;

fn visible<T>(items: &[T], format: impl Fn(&T) -> String) -> String {
    let mut labels: Vec<_> = items.iter().take(LIMIT).map(format).collect();
    if items.len() > LIMIT {
        labels.push(format!("+{} more", items.len() - LIMIT));
    }
    labels.join(", ")
}

fn describe(changes: Option<Vec<LineChange>>) -> String {
    let Some(changes) = changes else {
        return "ambiguous line positions".into();
    };
    visible(&changes, |change| {
        let start = change.original.start;
        let end = change.original.end;
        if start == end {
            format!(
                "inserted {} {}",
                count(change.added, "line"),
                boundary(start)
            )
        } else {
            let verb = if change.added == 0 {
                "deleted"
            } else {
                "changed"
            };
            format!("{verb} {}", line_range(start, end))
        }
    })
}

// Bound the collision list independently from the unrelated edits, so a
// distant overlap cannot be hidden behind the first few changes.
fn explain(review: Option<Review>) -> ReviewLabel {
    let Some(review) = review else {
        return ReviewLabel {
            reason: "ambiguous alignment",
            detail: "    Several alignments are possible. Review the whole file.".into(),
        };
    };
    let first = review.sites[0].kind;
    let reason = if review.sites.iter().any(|site| site.kind != first) {
        "multiple conflicts"
    } else {
        match first {
            Blocker::Overlap => "overlapping edits",
            Blocker::Adjacent => "adjacent edits",
            Blocker::Insertion => "same insertion point",
            Blocker::Ambiguous => "ambiguous alignment",
        }
    };
    let shown = &review.sites[..review.sites.len().min(LIMIT)];
    let width = shown
        .iter()
        .map(|s| label(s.kind).len())
        .fold("Also review".len(), usize::max)
        + 2;
    let mut lines: Vec<_> = shown
        .iter()
        .map(|s| {
            format!(
                "      {:width$}local {} | registry {}",
                label(s.kind),
                position(&s.local),
                position(&s.incoming)
            )
        })
        .collect();
    if review.sites.len() > LIMIT {
        lines.push(format!(
            "      +{}",
            count(review.sites.len() - LIMIT, "more conflict site")
        ));
    }
    for (name, spans) in [
        ("local", &review.other_local),
        ("registry", &review.other_incoming),
    ] {
        if !spans.is_empty() {
            lines.push(format!(
                "      {:width$}{name} {}",
                "Also review",
                visible(spans, position)
            ));
        }
    }
    if shown.iter().any(|s| s.kind == Blocker::Adjacent) {
        lines.push(
            "    A line count changed. These edits need an unchanged line between them.".into(),
        );
    }
    if !review.other_local.is_empty() || !review.other_incoming.is_empty() {
        lines.push("    Review the whole file, including changes outside the conflict.".into());
    }
    ReviewLabel {
        reason,
        detail: lines.join("\n"),
    }
}

type Outcome = (Result<String, Issue>, Option<Box<Locations>>);

pub fn analyze(
    base: &str,
    local: &str,
    incoming: &str,
    report: bool,
) -> Result<Outcome, regpick_merge::Aborted> {
    let analysis = regpick_merge::analyze(base, local, incoming, report)?;
    let locations = analysis.locations.map(|positions| {
        Box::new(Locations {
            local: describe(positions.local),
            registry: describe(positions.incoming),
            review: (analysis.result == Err(Conflict::Overlap)).then(|| explain(positions.review)),
        })
    });
    Ok((analysis.result.map_err(Issue::Text), locations))
}
