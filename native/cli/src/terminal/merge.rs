use crate::cli::count;
use regpick_core::interaction::{Blocker, LineChange, Review, Span};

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

pub fn describe(changes: Option<&[LineChange]>) -> String {
    let Some(changes) = changes else {
        return "ambiguous line positions".into();
    };
    visible(changes, |change| {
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
pub fn explain(review: Option<&Review>) -> String {
    let Some(review) = review else {
        return "    Several alignments are possible. Review the whole file.".into();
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
    lines.join("\n")
}
