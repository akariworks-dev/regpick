//! Conservative three-way line merge. Distinct lines are interned once,
//! so every cell compares integer IDs, even on files with very long lines.
//! Use linear scans for pure insertions/deletions and a bounded edit band
//! for mixed changes. No quadratic full-file matrix or script enumeration.
#![forbid(unsafe_code)]
mod alignment;
mod budget;
mod myers;
mod patch;
mod review;
use alignment::align;
pub use budget::Aborted;
use budget::Budget;
pub use patch::{MAX_PATCH_BYTES, patch};
pub use regpick_policy::Blocker;
use regpick_policy::{Edit, consensus};
pub use review::{Review, Site, Span};
use std::collections::HashMap;

/// Per input. Callers may discard text beyond this limit during verified reads.
pub const MAX_BYTES: usize = 1024 * 1024;
const MAX_EDITS: usize = 2048;
const MAX_LINES: usize = 20_000;

/// Completed refusals are distinct from an aborted search.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Conflict {
    Unsupported,
    TooLarge,
    TooComplex,
    Overlap,
}

type Lines<'a> = &'a [u32];

/// A half-open, zero-based range in the original text. Insertions have
/// an empty range and deletions add zero lines.
#[derive(Debug, PartialEq, Eq)]
pub struct LineChange {
    pub original: std::ops::Range<usize>,
    pub added: usize,
}

/// An ambiguous alignment has no trustworthy line numbers for that side.
#[derive(Debug)]
pub struct Locations {
    pub local: Option<Vec<LineChange>>,
    pub incoming: Option<Vec<LineChange>>,
    /// Precise sites are available only for blocked, unambiguous scripts.
    pub review: Option<Review>,
}

#[derive(Debug)]
pub struct Analysis {
    pub result: Result<String, Conflict>,
    pub locations: Option<Locations>,
}

fn ranges(scripts: &[Vec<Edit<'_>>]) -> Option<Vec<LineChange>> {
    let [edits] = scripts else { return None };
    let mut lines: Vec<LineChange> = Vec::new();
    for edit in edits {
        let range = edit.range;
        if range.uncertain {
            return None;
        }
        if let Some(last) = lines.last_mut()
            && last.original.end == range.start
        {
            last.original.end = range.end;
            last.added += range.lines;
        } else {
            lines.push(LineChange {
                original: range.start..range.end,
                added: range.lines,
            });
        }
    }
    Some(lines)
}

/// Merge two independently changed texts against the same original.
/// The optional report describes both sides even when an overlap blocks
/// the merge. It contains positions without retaining any source text.
pub fn analyze(base: &str, local: &str, incoming: &str, report: bool) -> Result<Analysis, Aborted> {
    Budget::run(|budget| analyze_with(base, local, incoming, report, budget))
}

fn analyze_with(
    base: &str,
    local: &str,
    incoming: &str,
    report: bool,
    budget: &Budget<'_>,
) -> Analysis {
    let mut locations = None;
    let result = merge(base, local, incoming, budget, |left, right, blocked| {
        if report {
            locations = Some(Locations {
                local: ranges(left),
                incoming: ranges(right),
                review: if blocked {
                    review::conflicts(left, right)
                } else {
                    None
                },
            });
        }
    });
    Analysis { result, locations }
}

fn merge(
    base: &str,
    local: &str,
    incoming: &str,
    budget: &Budget<'_>,
    aligned: impl FnOnce(&[Vec<Edit<'_>>], &[Vec<Edit<'_>>], bool),
) -> Result<String, Conflict> {
    let inputs = [base, local, incoming];
    if inputs.iter().any(|text| text.len() > MAX_BYTES) {
        return Err(Conflict::TooLarge);
    }
    if inputs.iter().any(|text| text.contains(['\0', '\u{fffd}'])) {
        return Err(Conflict::Unsupported);
    }
    let mut lines = vec![];
    let mut ids = HashMap::new();
    let [base, local, incoming] = inputs.map(|s| {
        s.split_inclusive('\n')
            .take(MAX_LINES + 1)
            .map(|line| {
                *ids.entry(line).or_insert_with(|| {
                    let id = lines.len() as u32;
                    lines.push(line);
                    id
                })
            })
            .collect::<Vec<_>>()
    });
    if base.len().max(local.len()).max(incoming.len()) > MAX_LINES {
        return Err(Conflict::TooLarge);
    }
    let left = align(&base, &local, budget).ok_or(Conflict::TooComplex)?;
    let right = align(&base, &incoming, budget).ok_or(Conflict::TooComplex)?;
    if local == incoming {
        return Ok(inputs[1].to_owned());
    }
    let result = consensus(&base, &left, &right).ok_or(Conflict::Overlap);
    aligned(&left, &right, result.is_err());
    Ok(result?.into_iter().map(|id| lines[id as usize]).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn merge(base: &str, local: &str, incoming: &str) -> Result<String, Conflict> {
        analyze(base, local, incoming, false).unwrap().result
    }

    #[test]
    fn separate_and_adjacent_replacements_preserve_terminators() {
        assert_eq!(merge("a\r\nb", "A\r\nb", "a\r\nB").unwrap(), "A\r\nB");
        assert_eq!(
            merge("a\nb\nc\n", "a\nx\nb\nc\n", "a\nb\nC\n").unwrap(),
            "a\nx\nb\nC\n"
        );
        assert_eq!(merge("a\nb", "a\nx\nb", "a\nB"), Err(Conflict::Overlap));
        assert_eq!(merge("a", "b", "c"), Err(Conflict::Overlap));
    }

    #[test]
    fn never_guess_a_repeated_line_or_process_binary_text() {
        assert_eq!(merge("a\na\n", "a\n", "a\nA\n"), Err(Conflict::Overlap));
        assert_eq!(merge("x\0", "a", "b"), Err(Conflict::Unsupported));
        assert_eq!(
            merge("a", &"x\n".repeat(MAX_LINES + 1), "c"),
            Err(Conflict::TooLarge)
        );
        assert_eq!(
            merge("a", &"x\n".repeat(MAX_EDITS + 3), "c"),
            Err(Conflict::TooComplex)
        );
    }

    #[test]
    fn report_only_stable_ranges_in_original_coordinates() {
        let local = "a\nB\nC\nd\n";
        let result = analyze("a\nb\nc\nd\n", local, "a\nb\nD\nd\n", true).unwrap();
        assert_eq!(result.result, Err(Conflict::Overlap));
        let positions = result.locations.unwrap();
        assert_eq!(
            positions.local.unwrap(),
            [LineChange {
                original: 1..3,
                added: 2
            }]
        );
        assert_eq!(
            positions.incoming.unwrap(),
            [LineChange {
                original: 2..3,
                added: 1
            }]
        );

        let result = analyze("a\na\nb\nc\n", "a\nb\nc\n", "a\na\nb\n", true).unwrap();
        assert_eq!(result.result.unwrap(), "a\nb\n");
        let positions = result.locations.unwrap();
        assert!(positions.local.is_none());
        assert_eq!(
            positions.incoming.unwrap(),
            [LineChange {
                original: 3..4,
                added: 0
            }]
        );
        assert!(analyze("a", "b", "c", false).unwrap().locations.is_none());
    }

    #[test]
    fn one_missing_cell_or_an_emergency_never_returns_a_partial_analysis() {
        let run = |budget: &Budget<'_>| {
            budget.evaluate(|b| analyze_with("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n", true, b))
        };
        // One substitution on each side takes rows of widths 1, 2 and 3.
        assert_eq!(
            run(&Budget::new(12, &|| false)).unwrap().result.unwrap(),
            "A\nb\nC\n"
        );
        assert_eq!(run(&Budget::new(11, &|| false)).unwrap_err(), Aborted::Work);

        // First row, transition to the second side and final publication.
        for stop in [1, 4, 7] {
            let polls = std::cell::Cell::new(0);
            let stop_once = || {
                polls.set(polls.get() + 1);
                polls.get() == stop
            };
            assert_eq!(
                run(&Budget::new(12, &stop_once)).unwrap_err(),
                Aborted::Deadline
            );
        }
    }

    #[test]
    fn symmetry_and_identity_for_small_inputs() {
        let mut texts = vec![String::new()];
        for count in 1..=3 {
            for mask in 0..1 << count {
                texts.push(
                    (0..count)
                        .map(|i| if (mask >> i) & 1 == 1 { "a\n" } else { "b\n" })
                        .collect(),
                );
            }
        }
        for base in &texts {
            for a in &texts {
                assert_eq!(merge(base, base, a).unwrap(), *a);
                for b in &texts {
                    assert_eq!(merge(base, a, b), merge(base, b, a));
                }
            }
        }
    }
}
