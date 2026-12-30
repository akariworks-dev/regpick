//! Terminal review must identify exactly the blockers of the composer.
//! Sort the pair internally because the local edit can start later.
use crate::{Combine, Edit, combine, left_first};
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Blocker { Overlap, Adjacent, Insertion, Ambiguous }

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Contact { Separate, Shared, Blocked(Blocker) }

pub open spec fn ordered_relation(a: Edit, b: Edit) -> Combine {
    let same = a.replacement@ == b.replacement@;
    if a.range.start < b.range.start
        || (a.range.start == b.range.start && a.range.end <= b.range.end) {
        crate::merge::relation(a.range, b.range, same)
    } else {
        crate::merge::relation(b.range, a.range, same)
    }
}

/// A more precise terminal explanation cannot turn a conflict into an
/// applicable edit. The JSON protocol retains its single overlap category.
pub fn contact(local: Edit, incoming: Edit) -> (c: Contact)
    ensures
        (c == Contact::Separate) == (ordered_relation(local, incoming) == Combine::Append),
        (c == Contact::Shared) == (ordered_relation(local, incoming) == Combine::Duplicate),
        c == Contact::Blocked(Blocker::Ambiguous) ==> local.range.uncertain || incoming.range.uncertain,
        c == Contact::Blocked(Blocker::Insertion) ==> (
            local.range.start == local.range.end == incoming.range.start == incoming.range.end
            && local.replacement@ != incoming.replacement@
        ),
        c == Contact::Blocked(Blocker::Adjacent) ==> (
            (local.range.end == incoming.range.start || incoming.range.end == local.range.start)
            && (local.range.start + local.range.lines != local.range.end
                || incoming.range.start + incoming.range.lines != incoming.range.end)
        ),
{
    let (a,b) = if left_first(local.range, incoming.range) {
        (local.range, incoming.range)
    } else {
        (incoming.range, local.range)
    };
    let equal = a.start == b.start && a.end == b.end && local.replacement == incoming.replacement;
    assert(equal == (a.start == b.start && a.end == b.end && local.replacement@ =~= incoming.replacement@));
    match combine(a,b,equal) {
        Combine::Append => Contact::Separate,
        Combine::Duplicate => Contact::Shared,
        Combine::Overlap => {
            if a.start > a.end || b.start > b.end {
                return Contact::Blocked(Blocker::Overlap);
            }
            if a.uncertain || b.uncertain {
                Contact::Blocked(Blocker::Ambiguous)
            } else if a.start == a.end && b.start == b.end && a.start == b.start {
                Contact::Blocked(Blocker::Insertion)
            } else if a.end == b.start {
                Contact::Blocked(Blocker::Adjacent)
            } else {
                Contact::Blocked(Blocker::Overlap)
            }
        }
    }
}

}
