//! Translate two candidate alignments into a single edit script.
//! Independently of how the alignments were obtained, the script must
//! reconstruct the other sequence and flag every gap containing a
//! disagreement between the paths, and no other gap.
// Cargo erases the proof helpers exported alongside Edit.
use crate::edits::*;
use vstd::prelude::*;

verus! {

// A prefix of accepted edits emits the stated text before any continuation.
// Quantifying over the tail lets the loop extend a Vec at the end even
// though the sequence semantics consume edits from the front.
spec fn emits<'a>(
    base: Seq<u32>, edits: Seq<Edit<'a>>, prefix: Seq<u32>, previous: Option<Edit<'a>>,
) -> bool {
    forall |tail: Seq<Edit<'a>>|
        #[trigger] composition(base, edits + tail, Seq::empty(), None)
            == prepend(prefix, composition(base, tail, Seq::empty(), previous))
}

proof fn begin_script<'a>(base: Seq<u32>, other: Seq<u32>, edits: Seq<Edit<'a>>)
    requires edits.len() == 0,
    ensures emits(base, edits, other.take(0), None),
{
    assert forall |tail: Seq<Edit<'a>>|
        #[trigger] composition(base, edits + tail, Seq::empty(), None)
            == prepend(other.take(0), composition(base, tail, Seq::empty(), None)) by {
        assert(edits + tail =~= tail);
        if let Some(text) = composition(base, tail, Seq::empty(), None) {
            assert(other.take(0) + text =~= text);
        }
    }
}

proof fn finish_script<'a>(
    base: Seq<u32>, other: Seq<u32>, edits: Seq<Edit<'a>>, written: int, previous: Option<Edit<'a>>,
)
    requires
        0 <= cursor(previous) <= base.len(),
        0 <= written <= other.len(),
        emits(base, edits, other.take(written), previous),
        base.skip(cursor(previous)) == other.skip(written),
    ensures composition(base, edits, Seq::empty(), None) == Some(other),
{
    let empty: Seq<Edit<'a>> = Seq::empty();
    assert(edits + empty =~= edits);
    assert(composition(base, edits + empty, empty, None)
        == prepend(other.take(written), composition(base, empty, empty, previous)));
    assert(other.take(written) + base.skip(cursor(previous)) =~= other);
}

proof fn extend<'a>(
    base: Seq<u32>, edits: Seq<Edit<'a>>, prefix: Seq<u32>,
    previous: Option<Edit<'a>>, e: Edit<'a>,
)
    requires
        emits(base, edits, prefix, previous),
        0 <= cursor(previous) <= e.range.start <= e.range.end <= base.len(),
        decision(previous, e, base.len()) == crate::Combine::Append,
    ensures
        emits(base, edits.push(e), prefix + (
            base.subrange(cursor(previous), e.range.start as int) + e.replacement@
        ), Some(e)),
{
    let gap = base.subrange(cursor(previous), e.range.start as int);
    assert forall |tail: Seq<Edit<'a>>|
        #[trigger] composition(base, edits.push(e) + tail, Seq::empty(), None)
            == prepend(prefix + (gap + e.replacement@),
                composition(base, tail, Seq::empty(), Some(e))) by {
        let rest = seq![e] + tail;
        assert(edits.push(e) + tail =~= edits + rest);
        assert(composition(base, edits + rest, Seq::empty(), None)
            == prepend(prefix, composition(base, rest, Seq::empty(), previous)));
        assert(rest.skip(1) =~= tail);
        assert(composition(base, rest, Seq::empty(), previous)
            == prepend(gap + e.replacement@, composition(base, tail, Seq::empty(), Some(e))));
        associative(prefix, gap + e.replacement@, composition(base, tail, Seq::empty(), Some(e)));
    }
}

pub open spec fn matching_pair(
    base: Seq<u32>, other: Seq<u32>, path: Seq<(usize, usize)>, k: int,
) -> bool {
    let (i, j) = path[k];
    &&& i < base.len() && j < other.len()
    &&& base[i as int] == other[j as int]
    &&& k == 0 || (path[k-1].0 < i && path[k-1].1 < j)
}

pub open spec fn alignment(
    base: Seq<u32>, other: Seq<u32>, path: Seq<(usize, usize)>,
) -> bool {
    forall |k: int| 0 <= k < path.len() ==> #[trigger] matching_pair(base, other, path, k)
}

// Each emitted edit is the open interval between two consecutive
// agreed matches (or the file boundaries). The half-open rank interval
// [lo, hi) contains all and only the skipped, ambiguous matches.
pub open spec fn gap(
    base: Seq<u32>, other: Seq<u32>,
    left: Seq<(usize, usize)>, right: Seq<(usize, usize)>,
    edit: Edit, lo: int, hi: int,
) -> bool {
    let a = if lo == 0 { 0int } else { left[lo - 1].0 + 1 };
    let b = if lo == 0 { 0int } else { left[lo - 1].1 + 1 };
    let x = if hi == left.len() { base.len() as int } else { left[hi].0 as int };
    let y = if hi == left.len() { other.len() as int } else { left[hi].1 as int };
    &&& 0 <= lo <= hi <= left.len() == right.len()
    &&& lo == 0 || left[lo - 1] == right[lo - 1]
    &&& hi == left.len() || left[hi] == right[hi]
    &&& forall |k: int| lo <= k < hi ==> left[k] != right[k]
    &&& 0 <= a <= x <= base.len() && 0 <= b <= y <= other.len()
    &&& a != x || b != y
    &&& edit.range.start == a && edit.range.end == x
    &&& edit.replacement@ == other.subrange(b, y)
    &&& edit.range.uncertain == (lo < hi)
}

pub open spec fn classified(
    base: Seq<u32>, other: Seq<u32>,
    left: Seq<(usize, usize)>, right: Seq<(usize, usize)>, edit: Edit,
) -> bool {
    exists |lo: int, hi: int| #[trigger] gap(base, other, left, right, edit, lo, hi)
}

/// A disagreeing rank belongs to an emitted, nonempty ambiguous gap.
/// Checking only the flags on returned edits would not rule out omissions.
pub open spec fn covered(
    base: Seq<u32>, other: Seq<u32>,
    left: Seq<(usize, usize)>, right: Seq<(usize, usize)>, edits: Seq<Edit>, k: int,
) -> bool {
    exists |h: int, lo: int, hi: int|
        0 <= h < edits.len() && lo <= k < hi
        && #[trigger] gap(base, other, left, right, edits[h], lo, hi)
}

proof fn cover_gap<'a>(
    a: Seq<u32>, b: Seq<u32>, l: Seq<(usize, usize)>, r: Seq<(usize, usize)>,
    out: Seq<Edit<'a>>, edit: Edit<'a>, start: int, end: int,
)
    requires
        gap(a,b,l,r,edit,start,end),
        forall |k: int| 0 <= k < start && l[k] != r[k] ==> #[trigger] covered(a,b,l,r,out,k),
    ensures
        forall |k: int| 0 <= k < end && l[k] != r[k] ==> #[trigger] covered(a,b,l,r,out.push(edit),k),
{
    let next = out.push(edit);
    assert forall |k: int| 0 <= k < end && l[k] != r[k] implies
        #[trigger] covered(a,b,l,r,next,k) by {
        if k < start {
            assert(covered(a,b,l,r,out,k));
            let (h,lo,hi) = choose |h: int, lo: int, hi: int|
                0 <= h < out.len() && lo <= k < hi && #[trigger] gap(a,b,l,r,out[h],lo,hi);
            assert(gap(a,b,l,r,next[h],lo,hi));
        } else {
            assert(gap(a,b,l,r,next[out.len() as int],start,end));
        }
    }
}

fn valid(base: &[u32], other: &[u32], path: &[(usize, usize)], k: usize) -> (ok: bool)
    requires k < path.len(),
    ensures ok == matching_pair(base@, other@, path@, k as int),
{
    let (i, j) = path[k];
    i < base.len() && j < other.len() && base[i] == other[j]
        && (k == 0 || (path[k-1].0 < i && path[k-1].1 < j))
}

/// Only a match at the same rank in both paths can end a gap. A disagreement
/// marks the entire gap as ambiguous for the merge and location policies.
pub fn anchored_edits<'a>(
    base: &[u32], other: &'a [u32], early: &[(usize,usize)], late: &[(usize,usize)],
) -> (result: Option<Vec<Edit<'a>>>)
    ensures
        result.is_some() == (early.len() == late.len()
            && alignment(base@, other@, early@) && alignment(base@, other@, late@)),
        match result {
            Some(edits) => {
                &&& composition(base@, edits@, Seq::empty(), None) == Some(other@)
                &&& forall |h: int| 0 <= h < edits.len() ==>
                    classified(base@, other@, early@, late@, #[trigger] edits@[h])
                &&& forall |k: int| 0 <= k < early.len() && early@[k] != late@[k] ==>
                    #[trigger] covered(base@, other@, early@, late@, edits@, k)
            },
            None => true,
        },
{
    if early.len() != late.len() {
        return None;
    }
    let mut out: Vec<Edit<'a>> = Vec::new();
    let mut start = 0usize;
    let mut next = 0usize;
    let mut uncertain = false;
    let mut rank = 0usize;
    let ghost mut lo = 0int;
    let ghost mut previous: Option<Edit<'a>> = None;
    let ghost mut written = 0int;
    proof {
        begin_script(base@, other@, out@);
        assert(base@.take(0) =~= other@.take(0));
    }
    loop
        invariant
            0 <= lo <= rank <= early.len() == late.len(),
            if lo == 0 { start == 0 && next == 0 } else {
                &&& early@[lo-1] == late@[lo-1]
                &&& start == early@[lo-1].0 + 1 && next == early@[lo-1].1 + 1
            },
            uncertain == (lo < rank),
            lo < rank ==> start <= early@[rank-1].0 && next <= early@[rank-1].1,
            forall |k: int| 0 <= k < lo && early@[k] != late@[k] ==>
                #[trigger] covered(base@, other@, early@, late@, out@, k),
            forall |k: int| lo <= k < rank ==> early@[k] != late@[k],
            forall |h: int| 0 <= h < out.len() ==>
                classified(base@, other@, early@, late@, #[trigger] out@[h]),
            forall |k: int| 0 <= k < rank ==> #[trigger] matching_pair(base@, other@, early@, k),
            forall |k: int| 0 <= k < rank ==> #[trigger] matching_pair(base@, other@, late@, k),
            if rank == 0 { start == 0 && next == 0 }
            else { start <= early@[rank-1].0 + 1 && next <= early@[rank-1].1 + 1 },
            0 <= cursor(previous) <= start <= base.len(),
            0 <= written <= next <= other.len(),
            match previous {
                Some(e) => e.range.start <= e.range.end < start,
                None => true,
            },
            base@.subrange(cursor(previous), start as int)
                == other@.subrange(written, next as int),
            emits(base@, out@, other@.take(written), previous),
        decreases early.len() - rank + 1,
    {
        let i;
        let j;
        if rank == early.len() {
            i = base.len();
            j = other.len();
        } else {
            if !valid(base, other, early, rank) || !valid(base, other, late, rank) {
                return None;
            }
            i = early[rank].0;
            j = early[rank].1;
            if i != late[rank].0 || j != late[rank].1 {
                uncertain = true;
                rank += 1;
                continue;
            }
        }
        assert(start <= i && next <= j);
        if start != i || next != j {
            let ghost prior = out@;
            let edit = Edit::new(start, i, &other[next..j], uncertain);
            proof {
                extend(base@, out@, other@.take(written), previous, edit);
                assert(other@.take(written)
                    + (base@.subrange(cursor(previous), start as int) + edit.replacement@)
                    =~= other@.take(j as int));
                previous = Some(edit);
                written = j as int;
                assert(gap(base@, other@, early@, late@, edit, lo, rank as int));
                assert(classified(base@, other@, early@, late@, edit));
                cover_gap(base@, other@, early@, late@, out@, edit, lo, rank as int);
            }
            out.push(edit);
            assert(out@ == prior.push(edit));
        } else {
            assert(lo == rank) by {
                if lo < rank {
                    assert(matching_pair(base@, other@, early@, rank-1));
                    if rank < early.len() {
                        assert(matching_pair(base@, other@, early@, rank as int));
                    }
                }
            }
        }
        assert forall |k: int| 0 <= k < rank && early@[k] != late@[k] implies
            #[trigger] covered(base@, other@, early@, late@, out@, k) by {}
        proof {
            assert(base@.subrange(cursor(previous), i as int)
                =~= other@.subrange(written, j as int));
        }
        if rank == early.len() {
            proof {
                finish_script(base@, other@, out@, written, previous);
            }
            return Some(out);
        }
        proof {
            assert(base@.subrange(cursor(previous), i + 1)
                =~= other@.subrange(written, j + 1));
        }
        start = i + 1;
        next = j + 1;
        uncertain = false;
        rank += 1;
        proof { lo = rank as int; }
    }
}

pub open spec fn differences(base: Seq<u32>, other: Seq<u32>, n: int) -> nat
    recommends 0 <= n <= base.len(), n <= other.len(),
    decreases n,
{
    if n <= 0 { 0 }
    else if base[n-1] == other[n-1] { differences(base, other, n-1) }
    else { differences(base, other, n-1) + 1 }
}

proof fn monotone(base: Seq<u32>, other: Seq<u32>, i: int, n: int)
    requires 0 <= i <= n <= base.len(), n <= other.len(),
    ensures differences(base, other, i) <= differences(base, other, n),
    decreases n - i,
{
    if n > i {
        monotone(base, other, i, n-1);
    }
}

/// For equal line counts, also consider replacing each changed line at
/// its original position. Reject this alternative if it exceeds the budget.
/// Each replacement stands alone so adjacent one-line edits can compose.
pub fn positional_edits<'a>(
    base: &[u32], other: &'a [u32], limit: usize,
) -> (result: Option<Vec<Edit<'a>>>)
    ensures
        match result {
            Some(edits) => base.len() == other.len()
                && edits.len() == differences(base@, other@, base.len() as int)
                && edits.len() <= limit
                && composition(base@, edits@, Seq::empty(), None) == Some(other@),
            None => base.len() != other.len()
                || differences(base@, other@, base.len() as int) > limit,
        },
{
    if base.len() != other.len() {
        return None;
    }
    let mut out: Vec<Edit<'a>> = Vec::new();
    let mut i = 0usize;
    let ghost mut previous: Option<Edit<'a>> = None;
    proof {
        begin_script(base@, other@, out@);
        assert(base@.take(0) =~= other@.take(0));
    }
    while i < base.len()
        invariant
            i <= base.len() == other.len(),
            out.len() <= limit,
            out.len() == differences(base@, other@, i as int),
            0 <= cursor(previous) <= i,
            match previous {
                Some(e) => !e.range.uncertain && e.range.start + 1 == e.range.end && e.range.lines == 1,
                None => true,
            },
            base@.subrange(cursor(previous), i as int)
                == other@.subrange(cursor(previous), i as int),
            emits(base@, out@, other@.take(cursor(previous)), previous),
        decreases base.len() - i,
    {
        if base[i] != other[i] {
            if out.len() == limit {
                proof { monotone(base@, other@, i+1, base.len() as int); }
                return None;
            }
            let edit = Edit::new(i, i+1, &other[i..i+1], false);
            proof {
                let start = cursor(previous);
                extend(base@, out@, other@.take(start), previous, edit);
                assert(other@.take(start) + (base@.subrange(start, i as int) + edit.replacement@)
                    =~= other@.take(i+1));
                previous = Some(edit);
            }
            out.push(edit);
        }
        assert(base@.subrange(cursor(previous), i+1) =~= other@.subrange(cursor(previous), i+1));
        i += 1;
    }
    proof { finish_script(base@, other@, out@, cursor(previous), previous); }
    Some(out)
}

}
