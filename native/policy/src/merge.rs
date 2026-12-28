use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Hunk {
    pub start: usize,
    pub end: usize,
    pub lines: usize,
    pub uncertain: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Combine { Append, Duplicate, Overlap }

/// An edit may be appended after a stable separator. Touching edits can
/// only be joined when both are unambiguous in-place replacements. Equal
/// text is not enough to deduplicate edits at different locations.
pub fn combine(left: Hunk, right: Hunk, equal_text: bool) -> (result: Combine)
    ensures
        result == Combine::Append ==> (
            left.start <= left.end && left.end <= right.start && right.start <= right.end
        ),
        result == Combine::Append && left.end == right.start ==> (
            !left.uncertain && !right.uncertain
            && left.start + left.lines == left.end
            && right.start + right.lines == right.end
        ),
        result == Combine::Duplicate ==> (
            equal_text && !left.uncertain && !right.uncertain
            && left.start == right.start && left.end == right.end
        ),
        left.start <= left.end && left.end < right.start && right.start <= right.end
            ==> result == Combine::Append,
        left.end >= right.start && (left.uncertain || right.uncertain)
            ==> result == Combine::Overlap,
        left.end > right.start && !equal_text ==> result == Combine::Overlap,
{
    if left.start > left.end || right.start > right.end {
        return Combine::Overlap;
    }
    if left.end < right.start {
        return Combine::Append;
    }
    if left.uncertain || right.uncertain {
        return Combine::Overlap;
    }
    if left.start == right.start && left.end == right.end && equal_text {
        return Combine::Duplicate;
    }
    if left.end == right.start
        && left.end - left.start == left.lines
        && right.end - right.start == right.lines {
        return Combine::Append;
    }
    Combine::Overlap
}

}
