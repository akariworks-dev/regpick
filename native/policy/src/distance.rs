//! Search by increasing edit count. The first complete diagonal yields the
//! exact length needed for both the positional shortcut and mixed alignment.
//! The human-readable diff separately implements jsdiff's tie breaking.
use crate::frontier::*;
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MatchCount {
    Found(usize),
    OverLimit,
    Expired,
}

pub open spec fn exact(a: Seq<u32>, b: Seq<u32>, n: int) -> bool {
    &&& 0 <= n <= a.len() && n <= b.len()
    &&& possible(a, b, a.len() - n, b.len() - n, n)
    &&& forall|p: Seq<(usize, usize)>| #[trigger] crate::alignment(a, b, p) ==> p.len() <= n
}

/// Only paths of cost at least d remain possible. Among paths at cost
/// d, all those with at least i deletions have already been excluded.
spec fn remaining(a: Seq<u32>, b: Seq<u32>, d: int, i: int) -> bool {
    forall|p: Seq<(usize, usize)>| #[trigger]
        crate::alignment(a, b, p) ==> {
            let r = a.len() - p.len();
            let s = b.len() - p.len();
            &&& r >= 0 && s >= 0
            &&& r + s >= d
            &&& r + s == d ==> r < i
        }
}

proof fn initial(a: Seq<u32>, b: Seq<u32>)
    ensures
        remaining(a, b, 0, 1),
{
    assert forall|p: Seq<(usize, usize)>| #[trigger] crate::alignment(a, b, p) implies p.len()
        <= a.len() && p.len() <= b.len() by {
        if p.len() > 0 {
            spacing(a, b, p, 0, p.len() - 1);
            assert(crate::matching_pair(a, b, p, p.len() - 1));
        }
    }
}

proof fn exclude(a: Seq<u32>, b: Seq<u32>, r: int, s: int, n: int)
    requires
        0 <= r <= a.len(),
        0 <= s <= b.len(),
        remaining(a, b, r + s, r + 1),
        furthest(a, b, r, s, n),
        a.len() - r != b.len() - s || n < a.len() - r,
    ensures
        remaining(a, b, r + s, r),
{
    assert forall|p: Seq<(usize, usize)>| #[trigger]
        crate::alignment(a, b, p) && a.len() - p.len() == r && b.len() - p.len()
            == s implies false by {
        if p.len() > 0 {
            assert(crate::matching_pair(a, b, p, p.len() - 1));
        }
        assert(fits(a, b, r, s, p));
        assert(possible(a, b, r, s, p.len() as int));
        shorter(a, b, r, s, n + 1, p.len() as int);
    }
}

/// In-place Myers frontier. Visit deletion counts in descending order so
/// both predecessor entries are still from the previous edit depth.
pub fn longest_length<B: SearchBudget>(a: &[u32], b: &[u32], limit: usize, budget: &B) -> (result:
    MatchCount)
    ensures
        match result {
            MatchCount::Found(n) => exact(a@, b@, n as int) && a.len() + b.len() - 2 * n <= limit,
            MatchCount::OverLimit => forall|p: Seq<(usize, usize)>| #[trigger]
                crate::alignment(a@, b@, p) ==> a.len() + b.len() - 2 * p.len() > limit,
            MatchCount::Expired => true,
        },
{
    let mut row: Vec<usize> = Vec::new();
    let mut d = 0usize;
    proof {
        initial(a@, b@);
    }
    loop
        invariant
            d <= limit,
            row.len() == if d <= a.len() {
                d as int
            } else {
                a.len() + 1
            },
            remaining(a@, b@, d as int, d + 1),
            forall|j: int|
                0 <= j < row.len() && d - 1 - j <= b.len() ==> furthest(
                    a@,
                    b@,
                    j,
                    d - 1 - j,
                    #[trigger] row@[j] as int,
                ),
        decreases limit - d + 1,
    {
        if d <= a.len() {
            row.push(0);
        }
        if !budget.charge(row.len()) {
            return MatchCount::Expired;
        }
        let mut i = row.len();
        while i > 0 && d - (i - 1) <= b.len()
            invariant
                d <= limit,
                i <= row.len(),
                row.len() <= d + 1,
                row.len() <= a.len() + 1,
                row.len() == d + 1 || row.len() == a.len() + 1,
                remaining(a@, b@, d as int, i as int),
                forall|j: int|
                    0 <= j < i && d - 1 - j <= b.len() ==> predecessor(
                        a@,
                        b@,
                        j,
                        d - 1 - j,
                        #[trigger] row@[j] as int,
                    ),
                forall|j: int|
                    i <= j < row.len() && d - j <= b.len() ==> furthest(
                        a@,
                        b@,
                        j,
                        d - j,
                        #[trigger] row@[j] as int,
                    ),
            decreases i,
        {
            let r = i - 1;
            let s = d - r;
            let deleted = if r > 0 {
                row[r - 1]
            } else {
                0
            };
            let n = advance(a, b, false, r, s, deleted, row[r]);
            let required = a.len() - r;
            if required == b.len() - s && n >= required {
                proof {
                    shorter(a@, b@, r as int, s as int, required as int, n as int);
                    assert(exact(a@, b@, required as int));
                }
                return MatchCount::Found(required);
            }
            proof {
                exclude(a@, b@, r as int, s as int, n as int);
            }
            row.set(r, n);
            i -= 1;
        }
        assert(remaining(a@, b@, d + 1, d + 2));
        if d == limit {
            return MatchCount::OverLimit;
        }
        d += 1;
    }
}

} // verus!
