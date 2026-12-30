//! Automatic resolution requires every pairing to succeed and to yield
//! identical lines. A disagreement, even at the last pair, is a conflict.
use crate::{Edit, apply_edits};
use vstd::prelude::*;

verus! {

pub open spec fn pairing(
    base: Seq<u32>,
    left: Seq<Vec<Edit>>,
    right: Seq<Vec<Edit>>,
    i: int,
    j: int,
) -> Option<Seq<u32>>
    recommends
        0 <= i < left.len(),
        0 <= j < right.len(),
{
    crate::composition(base, left[i]@, right[j]@, None)
}

pub open spec fn agreement(base: Seq<u32>, left: Seq<Vec<Edit>>, right: Seq<Vec<Edit>>) -> Option<
    Seq<u32>,
> {
    if left.len() == 0 || right.len() == 0 {
        None
    } else {
        let first = pairing(base, left, right, 0, 0);
        if forall|i: int, j: int|
            0 <= i < left.len() && 0 <= j < right.len() ==> #[trigger] pairing(
                base,
                left,
                right,
                i,
                j,
            ) == first {
            first
        } else {
            None
        }
    }
}

/// Retain one result and at most one comparison copy. The selector
/// supplies one or two scripts per side, so at most four pairs.
pub fn consensus<'a>(base: &[u32], left: &[Vec<Edit<'a>>], right: &[Vec<Edit<'a>>]) -> (result:
    Option<Vec<u32>>)
    ensures
        agreement(base@, left@, right@) == match result {
            Some(out) => Some(out@),
            None => None,
        },
{
    if left.is_empty() || right.is_empty() {
        return None;
    }
    let first = apply_edits(base, &left[0], &right[0])?;
    let mut i = 0usize;
    let mut j = 1usize;
    while i < left.len()
        invariant
            0 < left.len(),
            0 < right.len(),
            i <= left.len(),
            j <= right.len(),
            pairing(base@, left@, right@, 0, 0) == Some(first@),
            forall|u: int, v: int|
                0 <= u < left.len() && 0 <= v < right.len() && (u < i || (u == i && v < j))
                    ==> #[trigger] pairing(base@, left@, right@, u, v) == Some(first@),
        decreases left.len() - i, right.len() - j,
    {
        if j == right.len() {
            i += 1;
            j = 0;
        } else {
            let text = apply_edits(base, &left[i], &right[j]);
            assert(pairing(base@, left@, right@, i as int, j as int) == match text {
                Some(t) => Some(t@),
                None => None,
            });
            let other = text?;
            let equal = first.as_slice() == other.as_slice();
            assert(equal == (first@ =~= other@));
            if !equal {
                return None;
            }
            j += 1;
        }
    }
    Some(first)
}

} // verus!
