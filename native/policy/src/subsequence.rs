//! A pure insertion or deletion must match every line of the shorter
//! input. Greedy scanning in either direction finds the corresponding
//! extreme placement, or proves that no such placement exists.
use vstd::prelude::*;

verus! {

pub open spec fn matched(a: Seq<u32>, b: Seq<u32>, p: Seq<usize>, k: int) -> bool {
    &&& p[k] < b.len()
    &&& a[k] == b[p[k] as int]
    &&& k == 0 || p[k-1] < p[k]
}

pub open spec fn embedding(a: Seq<u32>, b: Seq<u32>, p: Seq<usize>) -> bool {
    &&& p.len() == a.len()
    &&& forall |k: int| 0 <= k < a.len() ==> #[trigger] matched(a, b, p, k)
}

pub open spec fn extremal(a: Seq<u32>, b: Seq<u32>, p: Seq<usize>, last: bool) -> bool {
    &&& embedding(a, b, p)
    &&& forall |q: Seq<usize>| #[trigger] embedding(a, b, q) ==>
        forall |k: int| 0 <= k < a.len() ==>
            if last { p[k] >= #[trigger] q[k] } else { p[k] <= q[k] }
}

// Use the same invariant for both directions. A coordinate counts
// elements from the end when scanning backwards.
spec fn at(len: int, step: int, last: bool) -> int {
    if last { len - 1 - step } else { step }
}

spec fn column(p: Seq<usize>, m: int, step: int, last: bool) -> int {
    at(m, p[at(p.len() as int, step, last)] as int, last)
}

spec fn valid(a: Seq<u32>, b: Seq<u32>, p: Seq<usize>, step: int, last: bool) -> bool {
    let c = column(p, b.len() as int, step, last);
    &&& 0 <= c < b.len()
    &&& a[at(a.len() as int, step, last)] == b[at(b.len() as int, c, last)]
    &&& step == 0 || column(p, b.len() as int, step-1, last) < c
}

proof fn orientation(a: Seq<u32>, b: Seq<u32>, p: Seq<usize>, k: int, last: bool)
    requires embedding(a, b, p), 0 <= k < a.len(),
    ensures valid(a, b, p, k, last),
{
    let i = at(a.len() as int, k, last);
    assert(matched(a, b, p, i));
    if last && k > 0 { assert(matched(a, b, p, i+1)); }
}

pub fn subsequence(short: &[u32], long: &[u32], last: bool) -> (result: Option<Vec<usize>>)
    ensures
        match result {
            Some(p) => extremal(short@, long@, p@, last),
            None => forall |q: Seq<usize>| !#[trigger] embedding(short@, long@, q),
        },
{
    let mut path = vec![0usize; short.len()];
    let mut i = 0usize;
    let mut j = 0usize;
    let ghost a = short@;
    let ghost b = long@;
    let ghost m = b.len() as int;
    proof {
        assert forall |q: Seq<usize>| #[trigger] embedding(a, b, q) && a.len() > 0 implies
            column(q, m, 0, last) >= 0 by {
            orientation(a, b, q, 0, last);
        }
    }
    while i < short.len() && j < long.len()
        invariant
            i <= short.len(), j <= long.len(), path.len() == short.len(),
            a == short@, b == long@, m == b.len(),
            forall |k: int| 0 <= k < i ==> #[trigger] valid(a, b, path@, k, last),
            forall |k: int| 0 <= k < i ==> #[trigger] column(path@, m, k, last) < j,
            forall |q: Seq<usize>| #[trigger] embedding(a, b, q) ==> {
                &&& i < a.len() ==> column(q, m, i as int, last) >= j
                &&& forall |k: int| 0 <= k < i ==>
                    column(path@, m, k, last) <= #[trigger] column(q, m, k, last)
            },
        decreases long.len() - j,
    {
        let x = if last { short.len() - 1 - i } else { i };
        let y = if last { long.len() - 1 - j } else { j };
        let ghost prior = path@;
        let ghost row = i as int;
        if short[x] == long[y] {
            path.set(x, y);
            i += 1;
        }
        proof {
            assert forall |k: int| 0 <= k < i implies #[trigger] valid(a, b, path@, k, last)
                && column(path@, m, k, last) < j + 1 by {
                if k < row { assert(valid(a, b, prior, k, last)); }
                if k > 0 { assert(valid(a, b, prior, k - 1, last)); }
            }
            assert forall |k: int| 0 <= k < i implies
                #[trigger] column(path@, m, k, last) < j + 1 by {
                assert(valid(a, b, path@, k, last));
            }
            assert forall |q: Seq<usize>| #[trigger] embedding(a, b, q) implies {
                &&& i < a.len() ==> column(q, m, i as int, last) >= j + 1
                &&& forall |k: int| 0 <= k < i ==>
                    column(path@, m, k, last) <= #[trigger] column(q, m, k, last)
            } by {
                orientation(a, b, q, row, last);
                if i < a.len() { orientation(a, b, q, i as int, last); }
            }
        }
        j += 1;
    }
    if i < short.len() {
        assert forall |q: Seq<usize>| !#[trigger] embedding(a, b, q) by {
            if embedding(a, b, q) { orientation(a, b, q, i as int, last); }
        }
        return None;
    }
    proof {
        assert forall |k: int| 0 <= k < a.len() implies #[trigger] matched(a, b, path@, k) by {
            let step = at(a.len() as int, k, last);
            assert(valid(a, b, path@, step, last));
            if last && k > 0 { assert(valid(a, b, path@, step+1, last)); }
        }
        assert forall |q: Seq<usize>| #[trigger] embedding(a, b, q) implies
            forall |k: int| 0 <= k < a.len() ==>
                if last { path@[k] >= #[trigger] q[k] } else { path@[k] <= q[k] } by {
            assert forall |k: int| 0 <= k < a.len() implies
                if last { path@[k] >= #[trigger] q[k] } else { path@[k] <= q[k] } by {
                let step = at(a.len() as int, k, last);
                assert(column(path@, m, step, last) <= column(q, m, step, last));
            }
        }
    }
    Some(path)
}

}
