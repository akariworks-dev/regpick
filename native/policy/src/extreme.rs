//! Reconstruct the two coordinate-wise extreme longest common subsequences.
//! Their agreement at a rank is equivalent to agreement of all longest
//! paths at that rank. Proof sequences are erased from the Cargo build.
use crate::{SearchBudget, alignment_cut, subsequence};
use vstd::prelude::*;

verus! {

type Pair = (usize, usize);

pub open spec fn preferred(x: Pair, y: Pair, early: bool) -> bool {
    if early {
        x.0 <= y.0 && x.1 >= y.1
    } else {
        x.0 >= y.0 && x.1 <= y.1
    }
}

pub open spec fn longest(a: Seq<u32>, b: Seq<u32>, p: Seq<Pair>) -> bool {
    &&& crate::alignment(a, b, p)
    &&& forall|q: Seq<Pair>| #[trigger] crate::alignment(a, b, q) ==> q.len() <= p.len()
}

pub open spec fn extreme_path(a: Seq<u32>, b: Seq<u32>, p: Seq<Pair>, early: bool) -> bool {
    &&& longest(a, b, p)
    &&& forall|q: Seq<Pair>| #[trigger]
        crate::alignment(a, b, q) && q.len() == p.len() ==> forall|i: int|
            0 <= i < p.len() ==> preferred(p[i], #[trigger] q[i], early)
}

/// The i-th pairs of two longest paths cannot be strictly ordered on
/// both axes. Such a pair would let us splice in an extra match.
proof fn incomparable(a: Seq<u32>, b: Seq<u32>, p: Seq<Pair>, q: Seq<Pair>, i: int)
    requires
        longest(a, b, p),
        crate::alignment(a, b, q),
        p.len() == q.len(),
        0 <= i < p.len(),
    ensures
        !(p[i].0 < q[i].0 && p[i].1 < q[i].1),
{
    if p[i].0 < q[i].0 && p[i].1 < q[i].1 {
        let combined = p.take(i + 1) + q.skip(i);
        assert forall|k: int| 0 <= k < combined.len() implies #[trigger] crate::matching_pair(
            a,
            b,
            combined,
            k,
        ) by {
            if k <= i {
                assert(crate::matching_pair(a, b, p, k));
            } else {
                assert(crate::matching_pair(a, b, q, k - 1));
            }
        }
        assert(crate::alignment(a, b, combined));
    }
}

spec fn meet(p: Seq<Pair>, q: Seq<Pair>, early: bool) -> Seq<Pair> {
    Seq::new(
        p.len(),
        |i: int|
            if preferred(p[i], q[i], early) {
                p[i]
            } else {
                q[i]
            },
    )
}

/// The better pair at each rank is a real match and remains increasing.
/// Taking all those pairs at once gives another longest path.
proof fn meet_longest(a: Seq<u32>, b: Seq<u32>, p: Seq<Pair>, q: Seq<Pair>, early: bool)
    requires
        longest(a, b, p),
        crate::alignment(a, b, q),
        p.len() == q.len(),
    ensures
        longest(a, b, meet(p, q, early)),
        forall|i: int|
            0 <= i < p.len() ==> {
                &&& preferred(#[trigger] meet(p, q, early)[i], p[i], early)
                &&& preferred(meet(p, q, early)[i], q[i], early)
            },
{
    let z = meet(p, q, early);
    assert forall|i: int| 0 <= i < z.len() implies preferred(#[trigger] z[i], p[i], early)
        && preferred(z[i], q[i], early) by {
        incomparable(a, b, p, q, i);
        incomparable(a, b, q, p, i);
    }
    assert forall|i: int| 0 <= i < z.len() implies #[trigger] crate::matching_pair(a, b, z, i) by {
        assert(crate::matching_pair(a, b, p, i));
        assert(crate::matching_pair(a, b, q, i));
    }
}

spec fn shifted(p: Seq<Pair>, x: int, y: int) -> Seq<Pair> {
    Seq::new(p.len(), |i: int| ((p[i].0 + x) as usize, (p[i].1 + y) as usize))
}

spec fn relative(p: Seq<Pair>, t: int, x: int, y: int) -> Seq<Pair> {
    Seq::new((p.len() - t) as nat, |i: int| ((p[i + t].0 - x) as usize, (p[i + t].1 - y) as usize))
}

impl crate::Problem {
    proof fn join_paths(self, j: int, t: int, early: bool, l: Seq<Pair>, r: Seq<Pair>)
        requires
            self.certified(j, t, early),
            l.len() == t,
            r.len() == self.n - t,
            crate::alignment(self.a.take(self.h), self.b.take(j), l),
            crate::alignment(self.a.skip(self.h), self.b.skip(j), r),
        ensures
            longest(self.a, self.b, l + shifted(r, self.h, j)),
            self.crossing(l + shifted(r, self.h, j), j, t),
    {
        let a = self.a;
        let b = self.b;
        let h = self.h;
        let p = l + shifted(r, h, j);
        assert forall|i: int| 0 <= i < p.len() implies {
            &&& #[trigger] crate::matching_pair(a, b, p, i)
            &&& if i < t {
                p[i].0 < h && p[i].1 < j
            } else {
                p[i].0 >= h && p[i].1 >= j
            }
        } by {
            if i < t {
                assert(crate::matching_pair(a.take(h), b.take(j), l, i));
            } else {
                assert(crate::matching_pair(a.skip(h), b.skip(j), r, i - t));
                if i == t && t > 0 {
                    assert(crate::matching_pair(a.take(h), b.take(j), l, t - 1));
                }
                if i > t {
                    assert(crate::matching_pair(a.skip(h), b.skip(j), r, i - t - 1));
                }
            }
        }
        assert(crate::alignment(a, b, p));
        assert forall|i: int| 0 <= i < p.len() implies if i < t {
            #[trigger] p[i].0 < h && p[i].1 < j
        } else {
            p[i].0 >= h && p[i].1 >= j
        } by {
            assert(crate::matching_pair(a, b, p, i));
        }
    }

    /// The pointwise better path fits this same split. Restrict it to
    /// either child, where the inductive extremality guarantee applies.
    proof fn restrict(self, p: Seq<Pair>, z: Seq<Pair>, j: int, t: int, early: bool)
        requires
            self.certified(j, t, early),
            self.crossing(p, j, t),
            crate::alignment(self.a, self.b, z),
            z.len() == self.n == p.len(),
            forall|i: int| 0 <= i < z.len() ==> preferred(#[trigger] z[i], p[i], early),
        ensures
            self.crossing(z, j, t),
            crate::alignment(self.a.take(self.h), self.b.take(j), z.take(t)),
            crate::alignment(self.a.skip(self.h), self.b.skip(j), relative(z, t, self.h, j)),
    {
        let a = self.a;
        let b = self.b;
        let h = self.h;
        assert(self.bound(z, j, early));
        assert forall|i: int| 0 <= i < z.len() implies if i < t {
            #[trigger] z[i].0 < h && z[i].1 < j
        } else {
            z[i].0 >= h && z[i].1 >= j
        } by {
            assert(preferred(z[i], p[i], early));
        }
        let l = z.take(t);
        let r = relative(z, t, h, j);
        assert forall|i: int| 0 <= i < t implies #[trigger] crate::matching_pair(
            a.take(h),
            b.take(j),
            l,
            i,
        ) by {
            assert(crate::matching_pair(a, b, z, i));
        }
        assert forall|i: int| 0 <= i < r.len() implies #[trigger] crate::matching_pair(
            a.skip(h),
            b.skip(j),
            r,
            i,
        ) by {
            assert(crate::matching_pair(a, b, z, i + t));
        }
    }

    proof fn combine(self, j: int, t: int, early: bool, l: Seq<Pair>, r: Seq<Pair>)
        requires
            self.certified(j, t, early),
            l.len() == t,
            r.len() == self.n - t,
            extreme_path(self.a.take(self.h), self.b.take(j), l, early),
            extreme_path(self.a.skip(self.h), self.b.skip(j), r, early),
        ensures
            extreme_path(self.a, self.b, l + shifted(r, self.h, j), early),
    {
        let a = self.a;
        let b = self.b;
        let h = self.h;
        let p = l + shifted(r, h, j);
        self.join_paths(j, t, early, l, r);
        assert forall|q: Seq<Pair>| #[trigger]
            crate::alignment(a, b, q) && q.len() == p.len() implies forall|i: int|
            0 <= i < p.len() ==> preferred(p[i], #[trigger] q[i], early) by {
            let z = meet(p, q, early);
            meet_longest(a, b, p, q, early);
            self.restrict(p, z, j, t, early);
            let u = z.take(t);
            let v = relative(z, t, h, j);
            assert forall|i: int| 0 <= i < p.len() implies preferred(
                p[i],
                #[trigger] q[i],
                early,
            ) by {
                assert(preferred(z[i], q[i], early));
                if i < t {
                    assert(preferred(l[i], u[i], early));
                } else {
                    assert(crate::matching_pair(a.skip(h), b.skip(j), r, i - t));
                    assert(preferred(r[i - t], v[i - t], early));
                }
            }
        }
    }
}

spec fn pairs(indices: Seq<usize>, adding: bool) -> Seq<Pair> {
    Seq::new(
        indices.len(),
        |i: int|
            if adding {
                (i as usize, indices[i])
            } else {
                (indices[i], i as usize)
            },
    )
}

/// A full embedding fixes one axis of every possible optimal path.
proof fn embedding_path(a: Seq<u32>, b: Seq<u32>, indices: Seq<usize>, adding: bool, early: bool)
    requires
        a.len() <= usize::MAX,
        b.len() <= usize::MAX,
        crate::extremal(
            if adding {
                a
            } else {
                b
            },
            if adding {
                b
            } else {
                a
            },
            indices,
            early == adding,
        ),
    ensures
        extreme_path(a, b, pairs(indices, adding), early),
{
    let short = if adding {
        a
    } else {
        b
    };
    let long = if adding {
        b
    } else {
        a
    };
    let p = pairs(indices, adding);
    assert forall|i: int| 0 <= i < p.len() implies #[trigger] crate::matching_pair(a, b, p, i) by {
        assert(crate::matched(short, long, indices, i));
    }
    assert forall|q: Seq<Pair>| #[trigger] crate::alignment(a, b, q) implies q.len() <= p.len() && (
    q.len() == p.len() ==> forall|i: int|
        0 <= i < p.len() ==> preferred(p[i], #[trigger] q[i], early)) by {
        if q.len() > 0 {
            crate::spacing(a, b, q, 0, q.len() - 1);
            assert(crate::matching_pair(a, b, q, q.len() - 1));
        }
        if q.len() == p.len() {
            let placement = Seq::new(
                q.len(),
                |i: int|
                    if adding {
                        q[i].1
                    } else {
                        q[i].0
                    },
            );
            assert forall|i: int| 0 <= i < q.len() implies (if adding {
                #[trigger] q[i].0
            } else {
                q[i].1
            }) == i by {
                crate::spacing(a, b, q, 0, i);
                crate::spacing(a, b, q, i, q.len() - 1);
            }
            assert forall|i: int| 0 <= i < q.len() implies #[trigger] crate::matched(
                short,
                long,
                placement,
                i,
            ) by {
                assert(crate::matching_pair(a, b, q, i));
            }
            assert(crate::embedding(short, long, placement));
            assert forall|i: int| 0 <= i < p.len() implies preferred(
                p[i],
                #[trigger] q[i],
                early,
            ) by {
                assert(if early == adding {
                    indices[i] >= placement[i]
                } else {
                    indices[i] <= placement[i]
                });
            }
        }
    }
}

spec fn appended(
    a: Seq<u32>,
    b: Seq<u32>,
    early: bool,
    n: int,
    x: int,
    y: int,
    before: Seq<Pair>,
    after: Seq<Pair>,
    p: Seq<Pair>,
) -> bool {
    &&& p.len() == n
    &&& extreme_path(a, b, p, early)
    &&& after == before + shifted(p, x, y)
}

fn embed(a: &[u32], b: &[u32], early: bool, offset: Pair, out: &mut Vec<Pair>) -> (result: Option<
    (),
>)
    requires
        a.len() + offset.0 <= usize::MAX,
        b.len() + offset.1 <= usize::MAX,
    ensures
        result.is_some() ==> exists|p: Seq<Pair>| #[trigger]
            appended(
                a@,
                b@,
                early,
                vstd::math::min(a.len() as int, b.len() as int),
                offset.0 as int,
                offset.1 as int,
                old(out)@,
                final(out)@,
                p,
            ),
{
    let adding = a.len() < b.len();
    let (short, long) = if adding {
        (a, b)
    } else {
        (b, a)
    };
    let indices = subsequence(short, long, early == adding)?;
    let ghost p = pairs(indices@, adding);
    let ghost target = shifted(p, offset.0 as int, offset.1 as int);
    proof {
        embedding_path(a@, b@, indices@, adding, early);
    }
    let mut i = 0usize;
    assert(out@ + target.take(0) =~= out@);
    while i < indices.len()
        invariant
            i <= indices.len(),
            p.len() == indices.len(),
            p == pairs(indices@, adding),
            target == shifted(p, offset.0 as int, offset.1 as int),
            a.len() + offset.0 <= usize::MAX,
            b.len() + offset.1 <= usize::MAX,
            out@ == old(out)@ + target.take(i as int),
            crate::alignment(a@, b@, p),
        decreases indices.len() - i,
    {
        let j = indices[i];
        let (u, v) = if adding {
            (i, j)
        } else {
            (j, i)
        };
        assert(crate::matching_pair(a@, b@, p, i as int));
        let next = (offset.0 + u, offset.1 + v);
        assert(out@.push(next) =~= old(out)@ + target.take(i + 1));
        out.push(next);
        i += 1;
    }
    assert(target.take(i as int) =~= target);
    let ghost n = vstd::math::min(a.len() as int, b.len() as int);
    assert(appended(a@, b@, early, n, offset.0 as int, offset.1 as int, old(out)@, out@, p));
    assert(exists|q: Seq<Pair>| #[trigger]
        appended(a@, b@, early, n, offset.0 as int, offset.1 as int, old(out)@, out@, q));
    Some(())
}

impl crate::Problem {
    proof fn append_children(
        self,
        j: int,
        t: int,
        early: bool,
        x: int,
        y: int,
        before: Seq<Pair>,
        mid: Seq<Pair>,
        after: Seq<Pair>,
    )
        requires
            self.certified(j, t, early),
            x >= 0,
            y >= 0,
            x + self.a.len() <= usize::MAX,
            y + self.b.len() <= usize::MAX,
            exists|l: Seq<Pair>| #[trigger]
                appended(self.a.take(self.h), self.b.take(j), early, t, x, y, before, mid, l),
            exists|r: Seq<Pair>| #[trigger]
                appended(
                    self.a.skip(self.h),
                    self.b.skip(j),
                    early,
                    self.n - t,
                    x + self.h,
                    y + j,
                    mid,
                    after,
                    r,
                ),
        ensures
            exists|p: Seq<Pair>| #[trigger]
                appended(self.a, self.b, early, self.n, x, y, before, after, p),
    {
        let a = self.a;
        let b = self.b;
        let h = self.h;
        let l = choose|l: Seq<Pair>| #[trigger]
            appended(a.take(h), b.take(j), early, t, x, y, before, mid, l);
        let r = choose|r: Seq<Pair>| #[trigger]
            appended(a.skip(h), b.skip(j), early, self.n - t, x + h, y + j, mid, after, r);
        self.combine(j, t, early, l, r);
        let p = l + shifted(r, h, j);
        assert(after =~= before + shifted(p, x, y)) by {
            assert forall|i: int| 0 <= i < after.len() implies #[trigger] after[i] == (before
                + shifted(p, x, y))[i] by {
                if i >= mid.len() {
                    let k = i - mid.len();
                    assert(crate::matching_pair(a.skip(h), b.skip(j), r, k));
                }
            }
        }
        assert(appended(a, b, early, self.n, x, y, before, after, p));
    }
}

/// Append directly to one output vector. The proof describes each child
/// in local coordinates and translates its pairs back to the full input.
fn visit<B: SearchBudget>(
    a: &[u32],
    b: &[u32],
    n: usize,
    early: bool,
    offset: Pair,
    out: &mut Vec<Pair>,
    budget: &B,
) -> (result: Option<()>)
    requires
        a.len() + offset.0 <= usize::MAX,
        b.len() + offset.1 <= usize::MAX,
        n <= a.len(),
        n <= b.len(),
    ensures
        result.is_some() ==> exists|p: Seq<Pair>| #[trigger]
            appended(
                a@,
                b@,
                early,
                n as int,
                offset.0 as int,
                offset.1 as int,
                old(out)@,
                final(out)@,
                p,
            ),
    decreases a.len(),
{
    if !budget.charge(a.len()) || !budget.charge(b.len()) {
        return None;
    }
    if n == a.len() || n == b.len() {
        return embed(a, b, early, offset, out);
    }
    let h = a.len() / 2;
    let (j, t) = alignment_cut(a, b, n, early, budget)?;
    let ghost prob = crate::Problem { a: a@, b: b@, h: h as int, n: n as int };
    let (x, y) = offset;
    assert(prob.certified(j as int, t as int, early));
    if n == 0 {
        proof {
            let empty = Seq::<Pair>::empty();
            assert(extreme_path(a@, b@, empty, early));
            assert(out@ =~= old(out)@ + shifted(empty, x as int, y as int));
            assert(appended(a@, b@, early, 0, x as int, y as int, old(out)@, out@, empty));
        }
        return Some(());
    }
    visit(&a[0..h], &b[0..j], t, early, offset, out, budget)?;
    let ghost mid = out@;
    visit(&a[h..a.len()], &b[j..b.len()], n - t, early, (x + h, y + j), out, budget)?;
    proof {
        prob.append_children(j as int, t as int, early, x as int, y as int, old(out)@, mid, out@);
    }
    Some(())
}

/// A successful trace is longest and attains both coordinate extrema
/// simultaneously at every rank. An inconsistent distance, an impossible
/// path or an expired search budget can never yield a partial alignment.
pub fn extreme_alignment<B: SearchBudget>(
    a: &[u32],
    b: &[u32],
    n: usize,
    early: bool,
    budget: &B,
) -> (result: Option<Vec<Pair>>)
    ensures
        match result {
            Some(p) => p.len() == n && extreme_path(a@, b@, p@, early),
            None => true,
        },
{
    if n > a.len() || n > b.len() {
        return None;
    }
    let mut out = Vec::with_capacity(n);
    let ghost before = out@;
    visit(a, b, n, early, (0, 0), &mut out, budget)?;
    proof {
        let p = choose|p: Seq<Pair>| #[trigger]
            appended(a@, b@, early, n as int, 0, 0, before, out@, p);
        assert(out@ =~= p);
    }
    Some(out)
}

/// A match is stable only if every longest common subsequence uses the
/// same pair of positions at that rank, even when lines repeat.
pub open spec fn stable_match(a: Seq<u32>, b: Seq<u32>, p: Seq<Pair>, i: int) -> bool {
    forall|q: Seq<Pair>| #[trigger] crate::alignment(a, b, q) && q.len() == p.len() ==> p[i] == q[i]
}

pub open spec fn stable_script(
    a: Seq<u32>,
    b: Seq<u32>,
    edits: Seq<crate::Edit>,
    p: Seq<Pair>,
    q: Seq<Pair>,
) -> bool {
    &&& longest(a, b, p) && longest(a, b, q) && p.len() == q.len()
    &&& forall|i: int| 0 <= i < p.len() ==> (p[i] == q[i]) == #[trigger] stable_match(a, b, p, i)
    &&& forall|i: int| 0 <= i < edits.len() ==> crate::classified(a, b, p, q, #[trigger] edits[i])
    &&& forall|i: int| 0 <= i < p.len() && !stable_match(a, b, p, i) ==>
        #[trigger] crate::covered(a, b, p, q, edits, i)
}

pub fn stable_edits<'a, B: SearchBudget>(a: &[u32], b: &'a [u32], n: usize, budget: &B) -> (result:
    Option<Vec<crate::Edit<'a>>>)
    ensures
        match result {
            Some(edits) => {
                &&& crate::composition(a@, edits@, Seq::empty(), None) == Some(b@)
                &&& exists|p: Seq<Pair>, q: Seq<Pair>| #[trigger]
                    stable_script(a@, b@, edits@, p, q) && p.len() == n
            },
            None => true,
        },
{
    let early = extreme_alignment(a, b, n, true, budget)?;
    let late = extreme_alignment(a, b, n, false, budget)?;
    let edits = crate::anchored_edits(a, b, &early, &late)?;
    proof {
        let p = early@;
        let q = late@;
        assert forall|i: int| 0 <= i < p.len() implies (p[i] == q[i]) == #[trigger] stable_match(
            a@,
            b@,
            p,
            i,
        ) by {
            if p[i] == q[i] {
                assert forall|r: Seq<Pair>| #[trigger]
                    crate::alignment(a@, b@, r) && r.len() == p.len() implies p[i] == r[i] by {
                    assert(preferred(p[i], r[i], true));
                    assert(preferred(q[i], r[i], false));
                }
            }
        }
        assert(stable_script(a@, b@, edits@, p, q));
    }
    Some(edits)
}

} // verus!
