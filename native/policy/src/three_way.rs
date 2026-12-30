//! Connect selection of shortest alignments, conservative alternatives and
//! their composition. A completed one-sided merge must preserve the entire
//! changed side, even with repeated lines and multiple possible alignments.
//!
//! Find anchors shared by *every* shortest edit script. A forward and
//! backward greedy diff can agree even when a third alignment exists.
//!
//! The k-th match in any longest common subsequence (LCS) cannot be
//! strictly earlier in both texts than another possible k-th match.
//! Joining that prefix to the other suffix would give a longer LCS.
//! Thus at a given rank the leftmost base position and rightmost other
//! position form a possible pair. These extrema increase strictly with
//! rank, so taking them together gives a single valid LCS. The opposite
//! extrema give a second one. Exactly the pairs common at the same rank
//! in both alignments are stable.
//!
//! Use Hirschberg splits with a Myers frontier for each half. The two
//! children partition the edit budget D and halve the base length.
//! Total time is O((N+M)(D+1)), space O(N+M), including output.
use crate::{Edit, SearchBudget, consensus, edit_scripts};
use vstd::prelude::*;

verus! {

proof fn same_positions(a: Seq<u32>, i: int)
    requires
        0 <= i <= a.len(),
    ensures
        crate::differences(a, a, i) == 0,
    decreases i,
{
    if i > 0 {
        same_positions(a, i - 1);
    }
}

proof fn neutral(a: Seq<u32>, scripts: Seq<Vec<Edit>>, limit: int)
    requires
        crate::selected(a, a, scripts, limit),
        a.len() <= usize::MAX,
    ensures
        scripts.len() == 1,
        scripts[0]@ == Seq::<Edit>::empty(),
{
    let n = choose|n: int| crate::alternatives(a, a, scripts, limit, n);
    let path = Seq::new(a.len(), |i: int| (i as usize, i as usize));
    assert forall|k: int| 0 <= k < path.len() implies #[trigger] crate::matching_pair(
        a,
        a,
        path,
        k,
    ) by {
        assert(path[k] == (k as usize, k as usize));
        if k > 0 {
            assert(path[k - 1] == ((k - 1) as usize, (k - 1) as usize));
        }
    }
    assert(crate::alignment(a, a, path));
    assert(n == a.len());
    same_positions(a, a.len() as int);
    assert(scripts[0]@ =~= Seq::<Edit>::empty());
}

proof fn one_side(base: Seq<u32>, edits: Seq<Edit>, previous: Option<Edit>)
    ensures
        crate::composition(base, Seq::empty(), edits, previous) == crate::composition(
            base,
            edits,
            Seq::empty(),
            previous,
        ),
    decreases edits.len(),
{
    if edits.len() > 0 {
        one_side(base, edits.skip(1), previous);
        one_side(base, edits.skip(1), Some(edits[0]));
    }
}

proof fn reconstruct(a: Seq<u32>, b: Seq<u32>, scripts: Seq<Vec<Edit>>, limit: int)
    requires
        crate::selected(a, b, scripts, limit),
    ensures
        scripts.len() > 0,
        forall|i: int|
            0 <= i < scripts.len() ==> crate::composition(
                a,
                #[trigger] scripts[i]@,
                Seq::empty(),
                None,
            ) == Some(b),
{
    let n = choose|n: int| crate::alternatives(a, b, scripts, limit, n);
}

proof fn unchanged(
    base: Seq<u32>,
    local: Seq<u32>,
    incoming: Seq<u32>,
    left: Seq<Vec<Edit>>,
    right: Seq<Vec<Edit>>,
    limit: int,
)
    requires
        base.len() <= usize::MAX,
        crate::selected(base, local, left, limit),
        crate::selected(base, incoming, right, limit),
    ensures
        base == local ==> crate::agreement(base, left, right) == Some(incoming),
        base == incoming ==> crate::agreement(base, left, right) == Some(local),
{
    reconstruct(base, local, left, limit);
    reconstruct(base, incoming, right, limit);
    if base == local {
        neutral(base, left, limit);
        assert forall|i: int, j: int|
            0 <= i < left.len() && 0 <= j < right.len() implies #[trigger] crate::pairing(
            base,
            left,
            right,
            i,
            j,
        ) == Some(incoming) by {
            one_side(base, right[j]@, None);
        }
        assert(crate::pairing(base, left, right, 0, 0) == Some(incoming));
    }
    if base == incoming {
        neutral(base, right, limit);
        assert forall|i: int, j: int|
            0 <= i < left.len() && 0 <= j < right.len() implies #[trigger] crate::pairing(
            base,
            left,
            right,
            i,
            j,
        ) == Some(local) by {}
        assert(crate::pairing(base, left, right, 0, 0) == Some(local));
    }
}

pub enum LineComparison<'a> {
    Identical,
    Compared { left: Vec<Vec<Edit<'a>>>, right: Vec<Vec<Edit<'a>>>, lines: Option<Vec<u32>> },
}

/// None exposes no partial result. Only the completed alternatives enter
/// review. Identical texts can be returned verbatim by the byte adapter.
pub fn three_way<'a, B: SearchBudget>(
    base: &[u32],
    local: &'a [u32],
    incoming: &'a [u32],
    limit: usize,
    budget: &B,
) -> (result: Option<LineComparison<'a>>)
    ensures
        match result {
            Some(LineComparison::Identical) => local@ == incoming@,
            Some(LineComparison::Compared { left, right, lines }) => {
                let output = match lines {
                    Some(v) => Some(v@),
                    None => None,
                };
                &&& local@ != incoming@
                &&& crate::selected(base@, local@, left@, limit as int)
                &&& crate::selected(base@, incoming@, right@, limit as int)
                &&& output == crate::agreement(base@, left@, right@)
                &&& base@ == local@ ==> output == Some(incoming@)
                &&& base@ == incoming@ ==> output == Some(local@)
            },
            None => true,
        },
{
    // The identity alignment indexes each position with a usize.
    let _base_len = base.len();
    let left = edit_scripts(base, local, limit, budget)?;
    let right = edit_scripts(base, incoming, limit, budget)?;
    let identical = local == incoming;
    assert(identical == (local@ =~= incoming@));
    if identical {
        return Some(LineComparison::Identical);
    }
    proof {
        unchanged(base@, local@, incoming@, left@, right@, limit as int);
    }
    let lines = consensus(base, &left, &right);
    Some(LineComparison::Compared { left, right, lines })
}

} // verus!
