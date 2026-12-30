//! Conflict sites in the actual files. Keep only offsets and kinds. A
//! repeated line can obscure one position without obscuring later ones.
use regpick_policy::{Blocker, Contact, Edit, contact};
use std::ops::Range;

/// Zero-based range of replacement lines, empty at a deletion boundary.
/// None means the alignment was ambiguous.
pub type Span = Option<Range<usize>>;

#[derive(Debug, PartialEq, Eq)]
pub struct Site {
    pub kind: Blocker,
    pub local: Span,
    pub incoming: Span,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Review {
    pub sites: Vec<Site>,
    pub other_local: Vec<Span>,
    pub other_incoming: Vec<Span>,
}

struct Position {
    span: Span,
    paired: bool,
}

fn positions(edits: &[Edit<'_>]) -> Vec<Position> {
    let (mut original, mut written) = (0, 0);
    edits
        .iter()
        .map(|edit| {
            let range = edit.range;
            let start = written + (range.start - original);
            written = start + range.lines;
            original = range.end;
            Position {
                span: (!range.uncertain).then_some(start..written),
                paired: false,
            }
        })
        .collect()
}

fn remaining(positions: Vec<Position>) -> Vec<Span> {
    let mut result: Vec<Span> = Vec::new();
    for Position { span, paired } in positions {
        if paired {
            continue;
        }
        if let (Some(Some(last)), Some(next)) = (result.last_mut(), &span)
            && last.end == next.start
            && last.start != last.end
            && next.start != next.end
        {
            last.end = next.end;
        } else {
            result.push(span);
        }
    }
    result
}

fn record(sites: &mut Vec<Site>, site: Site) {
    // One replacement can touch several single-line replacements. Join
    // them only if they form one contiguous overlap in both files.
    if site.kind == Blocker::Overlap
        && let Some(previous) = sites.last_mut()
        && previous.kind == site.kind
        && let (Some(l), Some(r), Some(a), Some(b)) = (
            &mut previous.local,
            &mut previous.incoming,
            &site.local,
            &site.incoming,
        )
        && l.end >= a.start
        && r.end >= b.start
    {
        l.end = a.end;
        r.end = b.end;
    } else {
        sites.push(site);
    }
}

/// The scripts are ordered and disjoint on each side. Advance past a
/// range once it cannot meet any later edit. O(L+R+P) for P touching
/// pairs, plus comparing the content of identically positioned edits.
pub(super) fn conflicts(left: &[Vec<Edit<'_>>], right: &[Vec<Edit<'_>>]) -> Option<Review> {
    let ([ours], [theirs]) = (left, right) else {
        return None;
    };
    let mut local = positions(ours);
    let mut incoming = positions(theirs);
    let mut sites = vec![];
    let mut first = 0;
    for (i, &a) in ours.iter().enumerate() {
        while first < theirs.len() && theirs[first].range.end < a.range.start {
            first += 1;
        }
        for (j, &b) in theirs.iter().enumerate().skip(first) {
            if b.range.start > a.range.end {
                break;
            }
            let relation = contact(a, b);
            if relation == Contact::Separate {
                continue;
            }
            local[i].paired = true;
            incoming[j].paired = true;
            if let Contact::Blocked(kind) = relation {
                record(
                    &mut sites,
                    Site {
                        kind,
                        local: local[i].span.clone(),
                        incoming: incoming[j].span.clone(),
                    },
                );
            }
        }
    }
    (!sites.is_empty()).then(|| Review {
        sites,
        other_local: remaining(local),
        other_incoming: remaining(incoming),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Conflict, analyze};

    fn blocked(base: &str, local: &str, incoming: &str) -> Option<Review> {
        let result = analyze(base, local, incoming, true).unwrap();
        assert_eq!(result.result, Err(Conflict::Overlap));
        assert!(
            analyze(base, local, incoming, false)
                .unwrap()
                .locations
                .is_none()
        );
        result.locations.unwrap().review
    }

    #[test]
    fn report_both_actual_offsets_after_independent_insertions_and_deletions() {
        let base = "heading\nfirst\nanchor\nprivate\ngap\nend\n";
        let a = "intro\nheading\nfirst\nanchor\nmine\ngap\nend\n";
        let b = "heading\nanchor\nnew\nmore\ntext\ngap\nfooter\n";
        let focus = blocked(base, a, b).unwrap();
        assert_eq!(
            focus.sites,
            [Site {
                kind: Blocker::Overlap,
                local: Some(4..5),
                incoming: Some(2..5)
            }]
        );
        assert_eq!(focus.other_local, [Some(0..1)]);
        assert_eq!(focus.other_incoming, [Some(1..1), Some(6..7)]);
        let swapped = blocked(base, b, a).unwrap();
        assert_eq!(
            swapped.sites,
            [Site {
                kind: Blocker::Overlap,
                local: Some(2..5),
                incoming: Some(4..5)
            }]
        );
        assert_eq!(swapped.other_incoming, focus.other_local);
        assert_eq!(swapped.other_local, focus.other_incoming);
    }

    #[test]
    fn distinguish_boundary_conflicts_and_recover_precision_after_ambiguous_lines() {
        let sites = blocked(
            "first\na\nb\nc\nd\ne\nlast\n",
            "mine\na\nb\none\nextra\nc\nd\nlast\n",
            "first\nadded\na\nb\ntwo\nc\nd\nnew\nlast\n",
        )
        .unwrap()
        .sites;
        assert_eq!(
            sites,
            [
                Site {
                    kind: Blocker::Adjacent,
                    local: Some(0..1),
                    incoming: Some(1..2)
                },
                Site {
                    kind: Blocker::Insertion,
                    local: Some(3..5),
                    incoming: Some(4..5)
                },
                Site {
                    kind: Blocker::Overlap,
                    local: Some(7..7),
                    incoming: Some(7..8)
                },
            ]
        );
        let ambiguous = blocked("a\na\na\nb\nc\n", "a\na\nb\nmine\n", "x\na\na\nb\nnew\n").unwrap();
        assert_eq!(
            ambiguous.sites,
            [
                Site {
                    kind: Blocker::Ambiguous,
                    local: None,
                    incoming: Some(0..1)
                },
                Site {
                    kind: Blocker::Overlap,
                    local: Some(3..4),
                    incoming: Some(4..5)
                },
            ]
        );
        assert!(blocked("a\nb\nc\n", "b\nc\na\n", "a\nmine\nc\n").is_none());
    }

    #[test]
    fn coalesce_touching_conflicts_without_showing_shared_edits() {
        let review = blocked(
            "a\nb\nc\nd\ne\nf\n",
            "same\nx\ny\nd\ne\nours\n",
            "same\nX\nY\nD\nE\nf\n",
        )
        .unwrap();
        assert_eq!(
            review.sites,
            [Site {
                kind: Blocker::Overlap,
                local: Some(1..3),
                incoming: Some(1..3)
            }]
        );
        assert_eq!(review.other_local, [Some(5..6)]);
        assert_eq!(review.other_incoming, [Some(3..5)]);
    }
}
