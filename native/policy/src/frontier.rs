//! Furthest matches attainable with a fixed insertion and deletion budget.
//! The proof uses real strictly increasing pairs of equal line IDs. No
//! assumption about the edit distance or the uniqueness of an LCS is needed.
use vstd::prelude::*;

verus! {

pub open spec fn oriented(a: Seq<u32>, back: bool) -> Seq<u32> {
    if back {
        a.reverse()
    } else {
        a
    }
}

/// Earlier pairs also fit the budget, since each step on either axis
/// advances by at least one.
pub proof fn spacing(a: Seq<u32>, b: Seq<u32>, p: Seq<(usize, usize)>, i: int, j: int)
    requires
        crate::alignment(a, b, p),
        0 <= i <= j < p.len(),
    ensures
        p[i].0 + j - i <= p[j].0,
        p[i].1 + j - i <= p[j].1,
    decreases j - i,
{
    if i < j {
        spacing(a, b, p, i, j - 1);
        assert(crate::matching_pair(a, b, p, j));
    }
}

pub open spec fn fits(a: Seq<u32>, b: Seq<u32>, r: int, s: int, p: Seq<(usize, usize)>) -> bool {
    &&& r >= 0 && s >= 0
    &&& crate::alignment(a, b, p)
    &&& p.len() > 0 ==> p.last().0 < p.len() + r && p.last().1 < p.len() + s
}

pub open spec fn possible(a: Seq<u32>, b: Seq<u32>, r: int, s: int, n: int) -> bool {
    exists|p: Seq<(usize, usize)>| #[trigger] fits(a, b, r, s, p) && p.len() == n
}

pub open spec fn furthest(a: Seq<u32>, b: Seq<u32>, r: int, s: int, n: int) -> bool {
    &&& possible(a, b, r, s, n)
    &&& !possible(a, b, r, s, n + 1)
}

pub proof fn shorter(a: Seq<u32>, b: Seq<u32>, r: int, s: int, m: int, n: int)
    requires
        possible(a, b, r, s, n),
        0 <= m <= n,
    ensures
        possible(a, b, r, s, m),
{
    let p = choose|p: Seq<(usize, usize)>| #[trigger] fits(a, b, r, s, p) && p.len() == n;
    let q = p.take(m);
    assert forall|k: int| 0 <= k < m implies #[trigger] crate::matching_pair(a, b, q, k) by {
        assert(crate::matching_pair(a, b, p, k));
    }
    if m > 0 {
        spacing(a, b, p, m - 1, n - 1);
    }
    assert(fits(a, b, r, s, q));
}

proof fn extend(a: Seq<u32>, b: Seq<u32>, r: int, s: int, n: int)
    requires
        a.len() <= usize::MAX,
        b.len() <= usize::MAX,
        possible(a, b, r, s, n),
        0 <= n + r < a.len(),
        0 <= n + s < b.len(),
        a[n + r] == b[n + s],
    ensures
        possible(a, b, r, s, n + 1),
{
    let p = choose|p: Seq<(usize, usize)>| #[trigger] fits(a, b, r, s, p) && p.len() == n;
    let q = p.push(((n + r) as usize, (n + s) as usize));
    assert forall|k: int| 0 <= k <= n implies #[trigger] crate::matching_pair(a, b, q, k) by {
        if k < n {
            assert(crate::matching_pair(a, b, p, k));
        }
    }
    assert(fits(a, b, r, s, q));
}

/// Beyond both predecessors, the only way to gain another match is
/// to use both of the next positions. This justifies stopping at a mismatch.
proof fn boundary(a: Seq<u32>, b: Seq<u32>, r: int, s: int, n: int)
    requires
        n >= 0,
        !possible(a, b, r - 1, s, n + 1),
        !possible(a, b, r, s - 1, n + 1),
        possible(a, b, r, s, n + 1),
    ensures
        0 <= n + r < a.len(),
        0 <= n + s < b.len(),
        a[n + r] == b[n + s],
{
    let p = choose|p: Seq<(usize, usize)>| #[trigger] fits(a, b, r, s, p) && p.len() == n + 1;
    spacing(a, b, p, 0, n);
    assert(!fits(a, b, r - 1, s, p));
    assert(!fits(a, b, r, s - 1, p));
    assert(crate::matching_pair(a, b, p, n));
}

pub(crate) open spec fn predecessor(a: Seq<u32>, b: Seq<u32>, r: int, s: int, n: int) -> bool {
    if r < 0 || s < 0 {
        n == 0
    } else {
        furthest(a, b, r, s, n)
    }
}

proof fn seed(a: Seq<u32>, b: Seq<u32>, r: int, s: int, x: int, y: int, n: int)
    requires
        r >= 0,
        s >= 0,
        predecessor(a, b, r - 1, s, x),
        predecessor(a, b, r, s - 1, y),
        n == if x > y {
            x
        } else {
            y
        },
    ensures
        possible(a, b, r, s, n),
        !possible(a, b, r - 1, s, n + 1),
        !possible(a, b, r, s - 1, n + 1),
{
    if n == 0 {
        assert(fits(a, b, r, s, Seq::empty()));
    } else {
        let u = if x > y {
            r - 1
        } else {
            r
        };
        let v = if x > y {
            s
        } else {
            s - 1
        };
        assert(possible(a, b, u, v, n));
        let p = choose|p: Seq<(usize, usize)>| #[trigger] fits(a, b, u, v, p) && p.len() == n;
        assert(fits(a, b, r, s, p));
    }
    if possible(a, b, r - 1, s, n + 1) {
        shorter(a, b, r - 1, s, x + 1, n + 1);
    }
    if possible(a, b, r, s - 1, n + 1) {
        shorter(a, b, r, s - 1, y + 1, n + 1);
    }
}

pub(crate) fn advance(
    a: &[u32],
    b: &[u32],
    back: bool,
    r: usize,
    s: usize,
    deleted: usize,
    inserted: usize,
) -> (matches: usize)
    requires
        r <= a.len(),
        s <= b.len(),
        predecessor(oriented(a@, back), oriented(b@, back), r - 1, s as int, deleted as int),
        predecessor(oriented(a@, back), oriented(b@, back), r as int, s - 1, inserted as int),
    ensures
        furthest(oriented(a@, back), oriented(b@, back), r as int, s as int, matches as int),
{
    let ghost u = oriented(a@, back);
    let ghost v = oriented(b@, back);
    let mut n = if deleted > inserted {
        deleted
    } else {
        inserted
    };
    proof {
        seed(u, v, r as int, s as int, deleted as int, inserted as int, n as int);
    }
    while n < a.len() - r && n < b.len() - s
        invariant
            r <= a.len(),
            s <= b.len(),
            u == oriented(a@, back),
            v == oriented(b@, back),
            possible(u, v, r as int, s as int, n as int),
            !possible(u, v, r - 1, s as int, n + 1),
            !possible(u, v, r as int, s - 1, n + 1),
        decreases a.len() - n,
    {
        let i = if back {
            a.len() - (n + r) - 1
        } else {
            n + r
        };
        let j = if back {
            b.len() - (n + s) - 1
        } else {
            n + s
        };
        if a[i] != b[j] {
            proof {
                if possible(u, v, r as int, s as int, n + 1) {
                    boundary(u, v, r as int, s as int, n as int);
                }
            }
            return n;
        }
        proof {
            extend(u, v, r as int, s as int, n as int);
            if possible(u, v, r - 1, s as int, n + 2) {
                shorter(u, v, r - 1, s as int, n + 1, n + 2);
            }
            if possible(u, v, r as int, s - 1, n + 2) {
                shorter(u, v, r as int, s - 1, n + 1, n + 2);
            }
        }
        n += 1;
    }
    proof {
        if possible(u, v, r as int, s as int, n + 1) {
            boundary(u, v, r as int, s as int, n as int);
        }
    }
    n
}

/// A column k stands for the other text's prefix of length |a|+k-R.
/// One more deletion on this diagonal also requires one more insertion.
/// Minimizing deletions is therefore equivalent to minimizing edit cost.
pub ghost struct Band {
    pub a: Seq<u32>,
    pub b: Seq<u32>,
    pub removed: int,
    pub added: int,
}

impl Band {
    pub open spec fn column(self, k: int) -> int {
        self.a.len() + k - self.removed
    }

    pub open spec fn inserts(self, k: int, r: int) -> int {
        k + r - self.removed
    }

    pub open spec fn feasible(self, k: int, r: int) -> bool {
        let s = self.inserts(k, r);
        &&& 0 <= r <= self.removed && r <= self.a.len()
        &&& 0 <= s <= self.added && self.column(k) <= self.b.len()
        &&& possible(self.a, self.b, r, s, self.a.len() - r)
    }

    spec fn seen(self, k: int, r: int, i: int, j: int) -> bool {
        &&& self.feasible(k, r)
        &&& r < i || (r == i && self.inserts(k, r) < j)
    }

    spec fn best(self, k: int, value: int, i: int, j: int) -> bool {
        &&& value == self.removed + 1 || self.seen(k, value, i, j)
        &&& forall|r: int| #[trigger] self.seen(k, r, i, j) ==> value <= r
    }

    spec fn partial(self, out: Seq<usize>, i: int, j: int) -> bool {
        &&& out.len() == self.removed + self.added + 1
        &&& forall|k: int| 0 <= k < out.len() ==> self.best(k, #[trigger] out[k] as int, i, j)
    }

    pub open spec fn costs(self, out: Seq<usize>) -> bool {
        &&& out.len() == self.removed + self.added + 1
        &&& forall|k: int|
            0 <= k < out.len() ==> {
                &&& out[k] == self.removed + 1 || self.feasible(k, #[trigger] out[k] as int)
                &&& forall|r: int| #[trigger] self.feasible(k, r) ==> out[k] <= r
            }
    }

    proof fn update(self, x: Seq<usize>, y: Seq<usize>, i: int, j: int, n: int)
        requires
            0 <= i <= self.removed,
            i <= self.a.len(),
            0 <= j <= self.added,
            j <= self.b.len(),
            self.partial(x, i, j),
            furthest(self.a, self.b, i, j, n),
            y.len() == x.len(),
            forall|k: int|
                0 <= k < y.len() ==> #[trigger] y[k] == if k == self.removed - i + j && self.a.len()
                    - i <= n && self.a.len() - i + j <= self.b.len() && x[k] > i {
                    i
                } else {
                    x[k] as int
                },
        ensures
            self.partial(y, i, j + 1),
    {
        let d = self.removed - i + j;
        if self.a.len() - i <= n {
            shorter(self.a, self.b, i, j, self.a.len() - i, n);
        } else if self.feasible(d, i) {
            shorter(self.a, self.b, i, j, n + 1, self.a.len() - i);
        }
        assert forall|k: int| 0 <= k < y.len() implies self.best(
            k,
            #[trigger] y[k] as int,
            i,
            j + 1,
        ) by {
            assert(self.best(k, x[k] as int, i, j));
            assert forall|r: int| #[trigger] self.seen(k, r, i, j + 1) implies y[k] <= r by {
                if r != i || k != d {
                    assert(self.seen(k, r, i, j));
                }
            }
        }
    }

    proof fn finish_row(self, x: Seq<usize>, i: int, j: int)
        requires
            self.partial(x, i, j),
            j > self.added || j > self.b.len(),
        ensures
            self.partial(x, i + 1, 0),
    {
        assert forall|k: int| 0 <= k < x.len() implies self.best(
            k,
            #[trigger] x[k] as int,
            i + 1,
            0,
        ) by {
            assert(self.best(k, x[k] as int, i, j));
            assert forall|r: int| #[trigger] self.seen(k, r, i + 1, 0) implies x[k] <= r by {
                assert(self.seen(k, r, i, j));
            }
        }
    }

    proof fn finish(self, x: Seq<usize>, i: int)
        requires
            self.partial(x, i, 0),
            i > self.removed || i > self.a.len(),
        ensures
            self.costs(x),
    {
        assert forall|k: int| 0 <= k < x.len() implies {
            &&& x[k] == self.removed + 1 || self.feasible(k, #[trigger] x[k] as int)
            &&& forall|r: int| #[trigger] self.feasible(k, r) ==> x[k] <= r
        } by {
            assert(self.best(k, x[k] as int, i, 0));
            assert forall|r: int| #[trigger] self.feasible(k, r) implies x[k] <= r by {
                assert(self.seen(k, r, i, 0));
            }
        }
    }
}

/// Charge a whole frontier row or recursive subproblem before visiting it.
/// Exhaustion is sticky, even if a failed fast path tries another search.
pub fn reserve(remaining: Option<usize>, units: usize) -> (after: Option<usize>)
    ensures
        after.is_some() == (remaining.is_some() && units <= remaining.unwrap()),
        after.is_some() ==> after.unwrap() + units == remaining.unwrap(),
{
    match remaining {
        Some(n) if units <= n => Some(n - units),
        _ => None,
    }
}

/// A caller may also interrupt the search at any boundary. Irrespective
/// of its accounting, only complete alignments can reach composition.
pub trait SearchBudget {
    fn charge(&self, units: usize) -> bool;
}

pub fn deletion_costs<B: SearchBudget>(
    a: &[u32],
    b: &[u32],
    removed: usize,
    added: usize,
    back: bool,
    budget: &B,
) -> (result: Option<Vec<usize>>)
    ensures
        match result {
            Some(out) => (Band {
                a: oriented(a@, back),
                b: oriented(b@, back),
                removed: removed as int,
                added: added as int,
            }).costs(out@),
            None => true,
        },
{
    if removed >= usize::MAX - added {
        return None;
    }
    let ghost band = Band {
        a: oriented(a@, back),
        b: oriented(b@, back),
        removed: removed as int,
        added: added as int,
    };
    let mut out = vec![removed+1; removed+added+1];
    let last = if added < b.len() {
        added
    } else {
        b.len()
    };
    let mut row = vec![0usize; last+1];
    let mut r = 0usize;
    assert(band.partial(out@, 0, 0));
    while r <= removed && r <= a.len()
        invariant
            removed + added < usize::MAX,
            band.a == oriented(a@, back),
            band.b == oriented(b@, back),
            band.removed == removed,
            band.added == added,
            last <= added,
            last <= b.len(),
            last == added || last == b.len(),
            row.len() == last + 1,
            band.partial(out@, r as int, 0),
            forall|j: int|
                0 <= j <= last ==> predecessor(band.a, band.b, r - 1, j, #[trigger] row@[j] as int),
        decreases removed - r + 1,
    {
        if !budget.charge(row.len()) {
            return None;
        }
        let mut s = 0usize;
        while s <= last
            invariant
                removed + added < usize::MAX,
                band.a == oriented(a@, back),
                band.b == oriented(b@, back),
                band.removed == removed,
                band.added == added,
                last <= added,
                last <= b.len(),
                last == added || last == b.len(),
                row.len() == last + 1,
                r <= removed,
                r <= a.len(),
                s <= last + 1,
                band.partial(out@, r as int, s as int),
                forall|j: int|
                    0 <= j <= last ==> predecessor(
                        band.a,
                        band.b,
                        if j < s {
                            r as int
                        } else {
                            r - 1
                        },
                        j,
                        #[trigger] row@[j] as int,
                    ),
            decreases last - s + 1,
        {
            let ins = if s > 0 {
                row[s - 1]
            } else {
                0
            };
            let n = advance(a, b, back, r, s, row[s], ins);
            row.set(s, n);
            let ghost prior = out@;
            let k = removed - r + s;
            if a.len() - r <= n && a.len() - r <= b.len() - s && r < out[k] {
                out.set(k, r);
            }
            proof {
                band.update(prior, out@, r as int, s as int, n as int);
            }
            s += 1;
        }
        proof {
            band.finish_row(out@, r as int, s as int);
        }
        r += 1;
    }
    proof {
        band.finish(out@, r as int);
    }
    Some(out)
}

} // verus!
