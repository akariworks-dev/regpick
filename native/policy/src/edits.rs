//! Apply two edit scripts to the same interned sequence. Their alignment
//! and the interning of input bytes are separate from this contract.
use crate::{Combine, Hunk, combine, left_first};
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, Debug)]
pub struct Edit<'a> {
    pub range: Hunk,
    pub replacement: &'a [u32],
}

impl<'a> Edit<'a> {
    pub fn new(start: usize, end: usize, replacement: &'a [u32], uncertain: bool) -> (e: Self)
        ensures
            e.range.start == start, e.range.end == end,
            e.range.lines == replacement.len(), e.range.uncertain == uncertain,
            e.replacement@ == replacement@,
    {
        Self {
            range: Hunk { start, end, lines: replacement.len(), uncertain },
            replacement,
        }
    }
}

pub open spec fn cursor(previous: Option<Edit>) -> int {
    match previous {
        Some(p) => p.range.end as int,
        None => 0,
    }
}

pub open spec fn prepend(prefix: Seq<u32>, rest: Option<Seq<u32>>) -> Option<Seq<u32>> {
    match rest {
        Some(tail) => Some(prefix + tail),
        None => None,
    }
}

pub open spec fn decision(previous: Option<Edit>, e: Edit, length: nat) -> Combine {
    if e.range.end > length || e.range.start > e.range.end
        || e.range.lines != e.replacement@.len() {
        Combine::Overlap
    } else {
        match previous {
            Some(p) => crate::merge::relation(p.range, e.range, p.replacement@ == e.replacement@),
            None => Combine::Append,
        }
    }
}

/// Mathematical semantics of consuming the two scripts. Copy the unchanged
/// gap before each accepted edit and the trailing original lines at the end.
/// An overlap anywhere invalidates the entire result, including its prefix.
pub open spec fn composition<'a>(
    base: Seq<u32>, left: Seq<Edit<'a>>, right: Seq<Edit<'a>>, previous: Option<Edit<'a>>,
) -> Option<Seq<u32>>
    decreases left.len() + right.len(),
{
    let start = cursor(previous);
    if start > base.len() {
        None
    } else if left.len() == 0 && right.len() == 0 {
        Some(base.skip(start))
    } else {
        let take_left = right.len() == 0 || (left.len() > 0 && (
            left[0].range.start < right[0].range.start || (
                left[0].range.start == right[0].range.start && left[0].range.end <= right[0].range.end
            )
        ));
        let edit = if take_left { left[0] } else { right[0] };
        let l = if take_left { left.skip(1) } else { left };
        let r = if take_left { right } else { right.skip(1) };
        match decision(previous, edit, base.len()) {
            Combine::Overlap => None,
            Combine::Duplicate => composition(base, l, r, previous),
            Combine::Append => prepend(
                base.subrange(start, edit.range.start as int) + edit.replacement@,
                composition(base, l, r, Some(edit)),
            ),
        }
    }
}

fn append(out: &mut Vec<u32>, lines: &[u32])
    ensures final(out)@ == old(out)@ + lines@,
{
    out.extend_from_slice(lines);
    assert(out@ =~= old(out)@ + lines@);
}

fn check(previous: Option<Edit>, edit: Edit, length: usize) -> (d: Combine)
    ensures
        d == decision(previous, edit, length as nat),
        d == Combine::Append ==> 0 <= cursor(previous) <= edit.range.start <= edit.range.end <= length,
{
    if edit.range.end > length || edit.range.start > edit.range.end
        || edit.range.lines != edit.replacement.len() {
        return Combine::Overlap;
    }
    match previous {
        Some(prior) => {
            let eq = prior.replacement == edit.replacement;
            assert(eq == (prior.replacement@ =~= edit.replacement@));
            combine(prior.range, edit.range, eq)
        }
        None => Combine::Append,
    }
}


pub(crate) proof fn associative(x: Seq<u32>, y: Seq<u32>, rest: Option<Seq<u32>>)
    ensures prepend(x, prepend(y, rest)) == prepend(x + y, rest),
{
    if let Some(tail) = rest {
        assert(x + (y + tail) =~= (x + y) + tail);
    }
}

/// Consume one head on each iteration. No sorting, temporary edit lists
/// or recursion at runtime. Invalid ranges fail before any slice is taken.
pub fn apply_edits<'a>(
    base: &[u32], left: &[Edit<'a>], right: &[Edit<'a>],
) -> (result: Option<Vec<u32>>)
    ensures
        composition(base@, left@, right@, None) == match result {
            Some(out) => Some(out@),
            None => None,
        },
{
    let mut out = Vec::with_capacity(base.len());
    let mut previous: Option<Edit> = None;
    let mut l = left;
    let mut r = right;
    proof {
        if let Some(all) = composition(base@, left@, right@, None) {
            assert(out@ + all =~= all);
        }
    }

    while !l.is_empty() || !r.is_empty()
        invariant
            0 <= cursor(previous) <= base.len(),
            composition(base@, left@, right@, None)
                == prepend(out@, composition(base@, l@, r@, previous)),
        decreases l.len() + r.len(),
    {
        let ghost before_l = l@;
        let ghost before_r = r@;
        let edit;
        if r.is_empty() || (!l.is_empty() && left_first(l[0].range, r[0].range)) {
            edit = l[0];
            l = &l[1..];
        } else {
            edit = r[0];
            r = &r[1..];
        }
        let d = check(previous, edit, base.len());
        let start = match previous {
            Some(p) => p.range.end,
            None => 0,
        };
        proof {
            assert(composition(base@, before_l, before_r, previous) == match d {
                Combine::Overlap => None,
                Combine::Duplicate => composition(base@, l@, r@, previous),
                Combine::Append => prepend(
                    base@.subrange(start as int, edit.range.start as int) + edit.replacement@,
                    composition(base@, l@, r@, Some(edit)),
                ),
            });
        }
        match d {
            Combine::Overlap => return None,
            Combine::Duplicate => {},
            Combine::Append => {
                let gap = &base[start..edit.range.start];
                proof {
                    associative(out@, gap@ + edit.replacement@,
                        composition(base@, l@, r@, Some(edit)));
                    assert((out@ + gap@) + edit.replacement@ =~= out@ + (gap@ + edit.replacement@));
                }
                append(&mut out, gap);
                append(&mut out, edit.replacement);
                previous = Some(edit);
            }
        }
    }
    let start = match previous {
        Some(p) => p.range.end,
        None => 0,
    };
    append(&mut out, &base[start..]);
    Some(out)
}

}
