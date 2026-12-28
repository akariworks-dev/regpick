//! Certify an extreme middle-row split without trusting the proposed
//! distance. Every alignment crosses that row at a column in the band.
//! A cheaper split anywhere invalidates the proposed budget.
use crate::frontier::*;
use vstd::prelude::*;

verus! {

pub ghost struct Problem {
    pub a: Seq<u32>,
    pub b: Seq<u32>,
    pub h: int,
    pub n: int,
}

impl Problem {
    pub open spec fn valid(self) -> bool {
        &&& 0 <= self.h <= self.a.len() <= usize::MAX
        &&& self.b.len() <= usize::MAX
        &&& 0 <= self.n <= self.a.len() && self.n <= self.b.len()
    }

    pub open spec fn r(self) -> int {
        self.a.len() - self.n
    }

    pub open spec fn s(self) -> int {
        self.b.len() - self.n
    }

    pub open spec fn d(self) -> int {
        self.r() + self.s()
    }

    pub open spec fn left(self) -> Band {
        Band { a: self.a.take(self.h), b: self.b, removed: self.r(), added: self.s() }
    }

    pub open spec fn right(self) -> Band {
        Band {
            a: self.a.skip(self.h).reverse(),
            b: self.b.reverse(),
            removed: self.r(),
            added: self.s(),
        }
    }

    pub open spec fn crossing(self, p: Seq<(usize, usize)>, j: int, t: int) -> bool {
        &&& 0 <= j <= self.b.len()
        &&& 0 <= t <= p.len()
        &&& forall|k: int|
            0 <= k < p.len() ==> if k < t {
                #[trigger] p[k].0 < self.h && p[k].1 < j
            } else {
                p[k].0 >= self.h && p[k].1 >= j
            }
    }

    /// Take the first match on or below the middle row, or the end of B.
    pub proof fn divide(self, p: Seq<(usize, usize)>, i: int)
        requires
            self.valid(),
            crate::alignment(self.a, self.b, p),
            0 <= i <= p.len(),
            i > 0 ==> p[i - 1].0 < self.h,
        ensures
            exists|j: int, t: int| #[trigger] self.crossing(p, j, t),
        decreases p.len() - i,
    {
        if i < p.len() && p[i].0 < self.h {
            self.divide(p, i + 1);
        } else {
            let j = if i == p.len() {
                self.b.len() as int
            } else {
                p[i].1 as int
            };
            if i < p.len() {
                assert(crate::matching_pair(self.a, self.b, p, i));
            }
            assert forall|k: int| 0 <= k < p.len() implies if k < i {
                #[trigger] p[k].0 < self.h && p[k].1 < j
            } else {
                p[k].0 >= self.h && p[k].1 >= j
            } by {
                if k < i {
                    spacing(self.a, self.b, p, k, i - 1);
                    if i < p.len() {
                        spacing(self.a, self.b, p, k, i);
                    }
                    assert(crate::matching_pair(self.a, self.b, p, k));
                } else {
                    spacing(self.a, self.b, p, i, k);
                }
            }
            assert(self.crossing(p, j, i));
        }
    }

    /// Count deletions and insertions for both restrictions of an
    /// arbitrary path. The suffix traverses both texts in reverse.
    proof fn covers(self, p: Seq<(usize, usize)>, j: int, t: int)
        requires
            self.valid(),
            crate::alignment(self.a, self.b, p),
            self.crossing(p, j, t),
            p.len() >= self.n,
        ensures
            ({
                let k = self.r() - self.h + j;
                &&& 0 <= k <= self.d()
                &&& self.left().feasible(k, self.h - t)
                &&& self.right().feasible(self.d() - k, self.a.len() - self.h - (p.len() - t))
            }),
    {
        let a = self.a;
        let b = self.b;
        let u = p.len() - t;
        let h = self.h;
        let l = p.take(t);
        let q = Seq::new(
            u as nat,
            |i: int|
                (
                    (a.len() - 1 - p[p.len() - 1 - i].0) as usize,
                    (b.len() - 1 - p[p.len() - 1 - i].1) as usize,
                ),
        );
        if t > 0 {
            spacing(a, b, p, 0, t - 1);
        }
        if u > 0 {
            spacing(a, b, p, t, p.len() - 1);
            assert(crate::matching_pair(a, b, p, p.len() - 1));
        }
        assert(t <= h && t <= j);
        assert(u <= a.len() - h && u <= b.len() - j);
        assert forall|i: int| 0 <= i < t implies #[trigger] crate::matching_pair(
            self.left().a,
            b,
            l,
            i,
        ) by {
            assert(crate::matching_pair(a, b, p, i));
        }
        assert(fits(self.left().a, b, h - t, j - t, l));
        assert forall|i: int| 0 <= i < u implies #[trigger] crate::matching_pair(
            self.right().a,
            self.right().b,
            q,
            i,
        ) by {
            let v = p.len() - 1 - i;
            assert(crate::matching_pair(a, b, p, v));
            if i > 0 {
                assert(crate::matching_pair(a, b, p, v + 1));
            }
        }
        if u > 0 {
            assert(crate::matching_pair(a, b, p, t));
        }
        assert(fits(self.right().a, self.right().b, a.len() - h - u, b.len() - j - u, q));
    }
}

impl Problem {
    /// An early split places every possible match in the top half
    /// strictly before j. A late one bounds the bottom half instead.
    pub open spec fn bound(self, p: Seq<(usize, usize)>, j: int, early: bool) -> bool {
        forall|i: int|
            0 <= i < p.len() ==> if early {
                #[trigger] p[i].0 < self.h ==> p[i].1 < j
            } else {
                p[i].0 >= self.h ==> p[i].1 >= j
            }
    }

    pub open spec fn certified(self, j: int, t: int, early: bool) -> bool {
        &&& self.valid()
        &&& 0 <= j <= self.b.len()
        &&& 0 <= t <= self.n
        &&& t <= self.h && t <= j
        &&& self.n - t <= self.a.len() - self.h && self.n - t <= self.b.len() - j
        &&& forall|p: Seq<(usize, usize)>| #[trigger]
            crate::alignment(self.a, self.b, p) ==> {
                &&& p.len() <= self.n
                &&& p.len() == self.n ==> self.bound(p, j, early)
            }
    }

    spec fn total(self, x: Seq<usize>, y: Seq<usize>, k: int) -> int {
        x[k] + y[self.d() - k]
    }

    spec fn scanned(
        self,
        x: Seq<usize>,
        y: Seq<usize>,
        end: int,
        found: Option<usize>,
        early: bool,
    ) -> bool {
        &&& found.is_some() ==> {
            &&& found.unwrap() < end
            &&& self.total(x, y, found.unwrap() as int) == self.r()
        }
        &&& forall|k: int|
            0 <= k < end ==> {
                &&& #[trigger] self.total(x, y, k) >= self.r()
                &&& self.total(x, y, k) == self.r() ==> {
                    &&& found.is_some()
                    &&& if early {
                        k <= found.unwrap()
                    } else {
                        k >= found.unwrap()
                    }
                }
            }
    }

    proof fn certify(self, x: Seq<usize>, y: Seq<usize>, winner: usize, early: bool)
        requires
            self.valid(),
            self.left().costs(x),
            self.right().costs(y),
            self.scanned(x, y, self.d() + 1, Some(winner), early),
        ensures
            self.certified(self.left().column(winner as int), self.h - x[winner as int], early),
    {
        let w = winner as int;
        let j = self.left().column(w);
        assert(self.left().feasible(w, x[w] as int));
        assert(self.right().feasible(self.d() - w, y[self.d() - w] as int));
        assert forall|p: Seq<(usize, usize)>| #[trigger]
            crate::alignment(self.a, self.b, p) implies {
            &&& p.len() <= self.n
            &&& p.len() == self.n ==> self.bound(p, j, early)
        } by {
            if p.len() >= self.n {
                self.divide(p, 0);
                let (v, t) = choose|v: int, t: int| #[trigger] self.crossing(p, v, t);
                self.covers(p, v, t);
                let k = self.r() - self.h + v;
                assert(x[k] <= self.h - t);
                assert(y[self.d() - k] <= self.a.len() - self.h - (p.len() - t));
                assert(self.total(x, y, k) >= self.r());
                assert(self.total(x, y, k) == self.r());
                assert(if early {
                    v <= j
                } else {
                    v >= j
                });
            }
        }
    }
}

/// Each column of the middle row joins complementary diagonals.
/// Select the largest or smallest optimal column. Check the whole band
/// so an underestimated match count can never certify a shorter path.
pub fn alignment_cut<B: SearchBudget>(
    a: &[u32],
    b: &[u32],
    n: usize,
    early: bool,
    budget: &B,
) -> (result: Option<(usize, usize)>)
    ensures
        match result {
            Some((j, t)) => (Problem {
                a: a@,
                b: b@,
                h: a.len() as int / 2,
                n: n as int,
            }).certified(j as int, t as int, early),
            None => true,
        },
{
    if n > a.len() || n > b.len() {
        return None;
    }
    let h = a.len() / 2;
    let r = a.len() - n;
    let s = b.len() - n;
    if r >= usize::MAX - s {
        return None;
    }
    let d = r + s;
    let ghost p = Problem { a: a@, b: b@, h: h as int, n: n as int };
    let left = &a[0..h];
    let right = &a[h..a.len()];
    let x = deletion_costs(left, b, r, s, false, budget)?;
    let y = deletion_costs(right, b, r, s, true, budget)?;
    assert(p.left().costs(x@) && p.right().costs(y@));
    let mut found: Option<usize> = None;
    let mut k = 0usize;
    while k <= d
        invariant
            p.valid(),
            p.h == h,
            p.r() == r,
            p.d() == d,
            d < usize::MAX,
            p.a == a@,
            p.b == b@,
            p.n == n,
            p.left().costs(x@),
            p.right().costs(y@),
            p.scanned(x@, y@, k as int, found, early),
            k <= d + 1,
        decreases d + 1 - k,
    {
        let ghost prior = found;
        let l = x[k];
        let q = y[d - k];
        if l <= r {
            if q < r - l {
                return None;
            }
            if q == r - l && (early || found.is_none()) {
                found = Some(k);
            }
        }
        assert forall|i: int| 0 <= i <= k implies {
            &&& #[trigger] p.total(x@, y@, i) >= p.r()
            &&& p.total(x@, y@, i) == p.r() ==> {
                &&& found.is_some()
                &&& if early {
                    i <= found.unwrap()
                } else {
                    i >= found.unwrap()
                }
            }
        } by {
            if i < k {
                assert(p.scanned(x@, y@, k as int, prior, early));
            }
        }
        k += 1;
    }
    let w = found?;
    proof {
        p.certify(x@, y@, w, early);
    }
    let j = if w >= r {
        h + (w - r)
    } else {
        h - (r - w)
    };
    Some((j, h - x[w]))
}

} // verus!
