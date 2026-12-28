//! Conservative three-way line merge. Distinct lines are interned once,
//! so every cell compares integer IDs, even on files with very long lines.
//! Use linear scans for pure insertions/deletions and a bounded edit band
//! for mixed changes. No quadratic full-file matrix or script enumeration.
use regpick_policy::{Combine, Hunk, combine};
use std::collections::HashMap;
use std::time::{Duration, Instant};

const MAX_EDITS: usize = 2048;
const MAX_LINES: usize = 20_000;
const LIMIT: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Issue {
    Untracked,
    Deleted,
    MissingBase,
    Unsupported,
    TooLarge,
    Overlap,
}

impl Issue {
    pub fn name(self) -> &'static str {
        match self {
            Self::Untracked => "untracked",
            Self::Deleted => "deleted",
            Self::MissingBase => "missing_base",
            Self::Unsupported => "unsupported",
            Self::TooLarge => "too_large",
            Self::Overlap => "overlap",
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::Untracked => "file was never tracked",
            Self::Deleted => "file was deleted locally",
            Self::MissingBase => "no verified merge base",
            Self::Unsupported => "expected UTF-8 text",
            Self::TooLarge => "merge limit exceeded",
            Self::Overlap => "overlapping edits",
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
            Self::Unsupported => {
                "Compare the original and incoming files with a tool that supports their encoding."
            }
            Self::TooLarge => "Review files above the merge limit separately.",
            Self::Overlap => {
                "Compare the overlapping edits with --diff and reconcile them manually."
            }
        }
    }
}

type Lines<'a> = &'a [u32];

#[derive(Debug)]
struct Edit<'a> {
    range: Hunk,
    replacement: Lines<'a>,
}

impl<'a> Edit<'a> {
    fn new(start: usize, end: usize, replacement: Lines<'a>, uncertain: bool) -> Self {
        Self {
            range: Hunk {
                start,
                end,
                lines: replacement.len(),
                uncertain,
            },
            replacement,
        }
    }
}

#[derive(Clone, Copy)]
enum Placement {
    Deleted,
    Uncertain,
    At(usize),
}

fn anchors(other: Lines<'_>, matches: Vec<Placement>) -> Vec<Edit<'_>> {
    let mut edits = vec![];
    let (mut start, mut next, mut uncertain) = (0, 0, false);
    for (i, column) in matches
        .into_iter()
        .chain([Placement::At(other.len())])
        .enumerate()
    {
        match column {
            Placement::Uncertain => uncertain = true,
            Placement::Deleted => {}
            Placement::At(j) => {
                if i != start || j != next {
                    edits.push(Edit::new(start, i, &other[next..j], uncertain));
                }
                start = i + 1;
                next = j + 1;
                uncertain = false;
            }
        }
    }
    edits
}

/// Earliest and latest embeddings agree exactly at unambiguous anchors.
fn subsequence(base: Lines<'_>, other: Lines<'_>) -> Option<Vec<Placement>> {
    let adding = base.len() < other.len();
    let (short, long) = if adding { (base, other) } else { (other, base) };
    let mut earliest = Vec::with_capacity(short.len());
    let mut cursor = 0;
    for line in short {
        cursor += long[cursor..].iter().position(|v| v == line)?;
        earliest.push(cursor);
        cursor += 1;
    }
    let mut matches = vec![Placement::Deleted; base.len()];
    let mut end = long.len();
    for (i, line) in short.iter().enumerate().rev() {
        let j = long[..end].iter().rposition(|v| v == line)?;
        let (row, col) = if adding { (i, j) } else { (j, i) };
        matches[row] = if j == earliest[i] {
            Placement::At(col)
        } else {
            Placement::Uncertain
        };
        end = j;
    }
    Some(matches)
}

/// Myers' forward frontier. Only the exact distance is needed here, since
/// picking a single shortest path would hide ambiguous repeated lines.
fn distance(a: Lines<'_>, b: Lines<'_>, deadline: Instant) -> Option<usize> {
    let cap = MAX_EDITS.min(a.len() + b.len());
    let mut furthest = vec![0; 2 * cap + 3];
    for d in 0..=cap {
        if Instant::now() > deadline {
            return None;
        }
        for k in (-(d as isize)..=d as isize).step_by(2) {
            let slot = (cap as isize + 1 + k) as usize;
            let mut x = if k == -(d as isize)
                || (k != d as isize && furthest[slot - 1] < furthest[slot + 1])
            {
                furthest[slot + 1]
            } else {
                furthest[slot - 1] + 1
            };
            let mut y = (x as isize - k) as usize;
            while x < a.len() && y < b.len() && a[x] == b[y] {
                x += 1;
                y += 1;
            }
            furthest[slot] = x;
            if x >= a.len() && y >= b.len() {
                return Some(d);
            }
        }
    }
    None
}

fn stable(a: Lines<'_>, b: Lines<'_>, removed: usize, deadline: Instant) -> Option<Vec<Placement>> {
    const DROP: u8 = 1;
    const INSERT: u8 = 2;
    const MATCH: u8 = 4;
    const VISITED: u8 = 8;
    const INF: u16 = u16::MAX - 1;
    let added = b.len() + removed - a.len();
    let width = removed + added + 1;
    let mut paths = vec![0u8; (a.len() + 1) * width];
    let mut costs = vec![0u16; width];
    for i in 0..=a.len() {
        if Instant::now() > deadline {
            return None;
        }
        for j in i.saturating_sub(removed)..=b.len().min(i + added) {
            if i == 0 && j == 0 {
                continue;
            }
            let col = j + removed - i;
            let delete = if i > 0 && col + 1 < width {
                costs[col + 1] + 1
            } else {
                INF
            };
            let insert = if j > 0 && col > 0 {
                costs[col - 1] + 1
            } else {
                INF
            };
            let same = if i > 0 && j > 0 && a[i - 1] == b[j - 1] {
                costs[col]
            } else {
                INF
            };
            let cost = delete.min(insert).min(same);
            costs[col] = cost;
            paths[i * width + col] = (u8::from(cost == delete) * DROP)
                | (u8::from(cost == insert) * INSERT)
                | (u8::from(cost == same) * MATCH);
        }
    }
    paths[a.len() * width + added] |= VISITED;
    let mut matches = vec![Placement::Deleted; a.len()];
    for i in (1..=a.len()).rev() {
        if Instant::now() > deadline {
            return None;
        }
        let (mut column, mut ambiguous) = (None, false);
        for j in (i.saturating_sub(removed)..=b.len().min(i + added)).rev() {
            let index = i * width + j + removed - i;
            let flags = paths[index];
            if flags & VISITED == 0 {
                continue;
            }
            if flags & INSERT != 0 {
                paths[index - 1] |= VISITED;
            }
            if flags & DROP != 0 {
                paths[index - width + 1] |= VISITED;
                ambiguous = true;
            }
            if flags & MATCH != 0 {
                paths[index - width] |= VISITED;
                ambiguous |= column.is_some();
                column = Some(j - 1);
            }
        }
        if let Some(col) = column {
            matches[i - 1] = if ambiguous {
                Placement::Uncertain
            } else {
                Placement::At(col)
            };
        }
    }
    Some(matches)
}

fn align<'a>(base: Lines<'_>, other: Lines<'a>) -> Option<Vec<Vec<Edit<'a>>>> {
    let deadline = Instant::now() + LIMIT;
    if base.len().abs_diff(other.len()) > MAX_EDITS {
        return None;
    }
    if base.len() != other.len()
        && let Some(matches) = subsequence(base, other)
    {
        return Some(vec![anchors(other, matches)]);
    }
    let d = distance(base, other, deadline)?;
    let removed = (base.len() + d - other.len()) / 2;
    let mut scripts = vec![];
    if base.len() == other.len() {
        let mut replacements = Vec::new();
        for (i, (a, b)) in base.iter().zip(other).enumerate() {
            if a != b {
                replacements.push(Edit::new(i, i + 1, &other[i..=i], false));
                if replacements.len() * 2 > MAX_EDITS {
                    return None;
                }
            }
        }
        let shortest = replacements.len() == removed;
        scripts.push(replacements);
        if shortest {
            return Some(scripts);
        }
    }
    scripts.push(anchors(other, stable(base, other, removed, deadline)?));
    Some(scripts)
}

fn apply(base: Lines<'_>, left: &[Edit<'_>], right: &[Edit<'_>]) -> Option<Vec<u32>> {
    // Both edit scripts are already ordered. Merge their heads in O(L+R)
    // time and O(1) additional space instead of allocating a sorted copy.
    let mut a = left.iter().peekable();
    let mut b = right.iter().peekable();
    let edits = std::iter::from_fn(|| match (a.peek(), b.peek()) {
        (Some(l), Some(r)) if regpick_policy::left_first(l.range, r.range) => a.next(),
        (_, Some(_)) => b.next(),
        _ => a.next(),
    });
    let mut previous: Option<&Edit<'_>> = None;
    let mut output = Vec::with_capacity(base.len());
    for edit in edits {
        if let Some(prior) = previous {
            match combine(
                prior.range,
                edit.range,
                prior.replacement == edit.replacement,
            ) {
                Combine::Overlap => return None,
                Combine::Duplicate => continue,
                Combine::Append => {}
            }
        }
        let cursor = previous.map_or(0, |p| p.range.end);
        output.extend_from_slice(&base[cursor..edit.range.start]);
        output.extend_from_slice(edit.replacement);
        previous = Some(edit);
    }
    output.extend_from_slice(&base[previous.map_or(0, |p| p.range.end)..]);
    Some(output)
}

#[derive(Debug)]
pub struct Locations {
    pub local: String,
    pub registry: String,
}

fn describe(scripts: &[Vec<Edit<'_>>]) -> String {
    let [edits] = scripts else {
        return "ambiguous line positions".into();
    };
    let mut labels = Vec::with_capacity(5);
    let mut changes = edits.iter().map(|edit| edit.range).peekable();
    let mut count = 0;
    while let Some(mut range) = changes.next() {
        if range.uncertain {
            return "ambiguous line positions".into();
        }
        while let Some(next) = changes.next_if(|e| e.start == range.end) {
            if next.uncertain {
                return "ambiguous line positions".into();
            }
            range.end = next.end;
            range.lines += next.lines;
        }
        count += 1;
        if count > 4 {
            continue;
        }
        let Hunk {
            start, end, lines, ..
        } = range;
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

/// Positions are terminal-only and bounded to four ranges per side.
/// The callback runs before overlap detection so a blocked merge can
/// still explain both edits. It never receives source text.
pub fn analyze(
    base: &str,
    local: &str,
    incoming: &str,
    report: bool,
) -> (Result<String, Issue>, Option<Box<Locations>>) {
    let mut labels = None;
    let result = merge(base, local, incoming, |left, right| {
        if report {
            labels = Some(Box::new(Locations {
                local: describe(left),
                registry: describe(right),
            }));
        }
    });
    (result, labels)
}

fn merge(
    base: &str,
    local: &str,
    incoming: &str,
    aligned: impl FnOnce(&[Vec<Edit<'_>>], &[Vec<Edit<'_>>]),
) -> Result<String, Issue> {
    let inputs = [base, local, incoming];
    if inputs.iter().any(|text| text.len() > 1024 * 1024) {
        return Err(Issue::TooLarge);
    }
    if inputs.iter().any(|text| text.contains(['\0', '\u{fffd}'])) {
        return Err(Issue::Unsupported);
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
        return Err(Issue::TooLarge);
    }
    let left = align(&base, &local).ok_or(Issue::TooLarge)?;
    let right = align(&base, &incoming).ok_or(Issue::TooLarge)?;
    if local == incoming {
        return Ok(inputs[1].to_owned());
    }
    aligned(&left, &right);
    let mut result = None;
    for a in &left {
        for b in &right {
            let text = apply(&base, a, b).ok_or(Issue::Overlap)?;
            if result.as_ref().is_some_and(|first| *first != text) {
                return Err(Issue::Overlap);
            }
            result = Some(text);
        }
    }
    Ok(result
        .ok_or(Issue::Overlap)?
        .into_iter()
        .map(|id| lines[id as usize])
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn merge(base: &str, local: &str, incoming: &str) -> Result<String, Issue> {
        analyze(base, local, incoming, false).0
    }

    #[test]
    fn separate_and_adjacent_replacements_preserve_terminators() {
        assert_eq!(merge("a\r\nb", "A\r\nb", "a\r\nB").unwrap(), "A\r\nB");
        assert_eq!(
            merge("a\nb\nc\n", "a\nx\nb\nc\n", "a\nb\nC\n").unwrap(),
            "a\nx\nb\nC\n"
        );
        assert_eq!(merge("a\nb", "a\nx\nb", "a\nB"), Err(Issue::Overlap));
        assert_eq!(merge("a", "b", "c"), Err(Issue::Overlap));
    }

    #[test]
    fn never_guess_a_repeated_line_or_process_binary_text() {
        assert_eq!(merge("a\na\n", "a\n", "a\nA\n"), Err(Issue::Overlap));
        assert_eq!(merge("x\0", "a", "b"), Err(Issue::Unsupported));
        assert_eq!(
            merge("a", &"x\n".repeat(MAX_LINES + 1), "c"),
            Err(Issue::TooLarge)
        );
        assert_eq!(
            merge("a", &"x\n".repeat(MAX_EDITS + 3), "c"),
            Err(Issue::TooLarge)
        );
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
