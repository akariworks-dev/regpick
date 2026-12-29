//! Scope a dependency-ordered proposal after an interactive choice.
//! Edges are packed in one flat array. Row `i` ends at `rows[i].end`.
//! Providers outside the proposed changes are handled by state validation.
use vstd::prelude::*;

verus! {

#[derive(Debug, Clone, Copy)]
pub struct ScopeRow {
    pub end: usize,
    pub requested: bool,
    pub skipped: bool,
}

pub open spec fn start(rows: Seq<ScopeRow>, i: int) -> int
    recommends
        0 <= i <= rows.len(),
{
    if i == 0 {
        0int
    } else {
        rows[i - 1].end as int
    }
}

pub open spec fn ordered(rows: Seq<ScopeRow>, edges: Seq<usize>, i: int) -> bool {
    &&& 0 <= i < rows.len()
    &&& start(rows, i) <= rows[i].end <= edges.len()
    &&& forall|k: int| start(rows, i) <= k < rows[i].end ==> #[trigger] edges[k] < i
}

/// Invalid row boundaries, trailing edges and non-prior dependencies
/// make the entire input inadmissible.
pub open spec fn scope_graph(rows: Seq<ScopeRow>, edges: Seq<usize>) -> bool {
    &&& start(rows, rows.len() as int) == edges.len()
    &&& forall|i: int| 0 <= i < rows.len() ==> #[trigger] ordered(rows, edges, i)
}

pub open spec fn available(edges: Seq<usize>, from: int, to: int, selected: Seq<bool>) -> bool {
    forall|k: int| from <= k < to ==> selected[(#[trigger] edges[k]) as int]
}

/// A safe subset contains no skipped node and no consumer without a
/// dependency. It need not include any particular requested component.
pub open spec fn safe_scope(rows: Seq<ScopeRow>, edges: Seq<usize>, s: Seq<bool>) -> bool {
    &&& s.len() == rows.len()
    &&& forall|i: int|
        0 <= i < rows.len() && #[trigger] s[i] ==> !rows[i].skipped && available(
            edges,
            start(rows, i),
            rows[i].end as int,
            s,
        )
}

pub open spec fn contains_requested(
    rows: Seq<ScopeRow>,
    source: Seq<bool>,
    dest: Seq<bool>,
) -> bool {
    forall|i: int| 0 <= i < rows.len() && #[trigger] rows[i].requested && source[i] ==> dest[i]
}

pub open spec fn includes(dest: Seq<bool>, source: Seq<bool>) -> bool {
    forall|i: int| 0 <= i < source.len() && #[trigger] source[i] ==> dest[i]
}

/// All feasible requests survive. No result node is dispensable while
/// preserving those requests and the dependency rule.
pub open spec fn minimal_scope(rows: Seq<ScopeRow>, edges: Seq<usize>, s: Seq<bool>) -> bool {
    &&& safe_scope(rows, edges, s)
    &&& forall|alt: Seq<bool>| #[trigger]
        safe_scope(rows, edges, alt) ==> contains_requested(rows, alt, s)
    &&& forall|alt: Seq<bool>| #[trigger]
        safe_scope(rows, edges, alt) && contains_requested(rows, s, alt) ==> includes(alt, s)
}

spec fn computed(rows: Seq<ScopeRow>, edges: Seq<usize>, ready: Seq<bool>, i: int) -> bool {
    &&& ordered(rows, edges, i)
    &&& ready[i] == (!rows[i].skipped && available(
        edges,
        start(rows, i),
        rows[i].end as int,
        ready,
    ))
}

// A forward scan determines whether each component can be installed,
// independent of which components the user requested.
fn eligible(rows: &[ScopeRow], edges: &[usize]) -> (result: Option<Vec<bool>>)
    ensures
        result.is_some() == scope_graph(rows@, edges@),
        match result {
            Some(ready) => ready.len() == rows.len() && forall|i: int|
                0 <= i < rows.len() ==> #[trigger] computed(rows@, edges@, ready@, i),
            None => true,
        },
{
    let mut ready: Vec<bool> = Vec::with_capacity(rows.len());
    let mut i = 0usize;
    let mut at = 0usize;
    while i < rows.len()
        invariant
            i == ready.len() <= rows.len(),
            at == start(rows@, i as int),
            at <= edges.len(),
            forall|p: int| 0 <= p < i ==> #[trigger] computed(rows@, edges@, ready@, p),
        decreases rows.len() - i,
    {
        let row = rows[i];
        if row.end < at || row.end > edges.len() {
            assert(!ordered(rows@, edges@, i as int));
            return None;
        }
        let mut ok = !row.skipped;
        while at < row.end
            invariant
                i == ready.len() < rows.len(),
                row == rows@[i as int],
                0 <= start(rows@, i as int) <= at <= row.end <= edges.len(),
                forall|k: int|
                    0 <= start(rows@, i as int) <= k < at && at <= edges.len()
                        ==> #[trigger] edges@[k] < i,
                ok == (!row.skipped && available(
                    edges@,
                    start(rows@, i as int),
                    at as int,
                    ready@,
                )),
            decreases row.end - at,
        {
            let d = edges[at];
            if d >= i {
                assert(!ordered(rows@, edges@, i as int));
                return None;
            }
            if !ready[d] {
                ok = false;
            }
            at += 1;
        }
        let ghost prior = ready@;
        ready.push(ok);
        assert forall|p: int| 0 <= p <= i implies #[trigger] computed(rows@, edges@, ready@, p) by {
            if p < i {
                assert(computed(rows@, edges@, prior, p));
            }
            assert(ordered(rows@, edges@, p));
            assert forall|k: int| start(rows@, p) <= k < rows@[p].end implies ready@[(
            #[trigger] edges@[k]) as int] == prior[edges@[k] as int] by {
                assert(edges@[k] < p);
            }
            assert(available(edges@, start(rows@, p), rows@[p].end as int, ready@) == available(
                edges@,
                start(rows@, p),
                rows@[p].end as int,
                prior,
            ));
        }
        i += 1;
    }
    if at != edges.len() {
        return None;
    }
    assert forall|p: int| 0 <= p < rows.len() implies #[trigger] ordered(rows@, edges@, p) by {
        assert(computed(rows@, edges@, ready@, p));
    }
    Some(ready)
}

spec fn feasible(rows: Seq<ScopeRow>, edges: Seq<usize>, ready: Seq<bool>) -> bool {
    &&& ready.len() == rows.len()
    &&& forall|i: int| 0 <= i < rows.len() ==> #[trigger] computed(rows, edges, ready, i)
}

// Induct along dependency order. A skipped provider makes every path
// through it ineligible, regardless of the user's chosen roots.
proof fn maximal(rows: Seq<ScopeRow>, edges: Seq<usize>, ready: Seq<bool>, alt: Seq<bool>, i: int)
    requires
        feasible(rows, edges, ready),
        safe_scope(rows, edges, alt),
        0 <= i < rows.len(),
        alt[i],
    ensures
        ready[i],
    decreases i,
{
    assert(computed(rows, edges, ready, i));
    assert(available(edges, start(rows, i), rows[i].end as int, alt));
    assert forall|k: int| start(rows, i) <= k < rows[i].end implies ready[(
    #[trigger] edges[k]) as int] by {
        assert(edges[k] < i);
        maximal(rows, edges, ready, alt, edges[k] as int);
    }
}

spec fn needed(rows: Seq<ScopeRow>, edges: Seq<usize>, ready: Seq<bool>, keep: Seq<bool>) -> bool {
    forall|alt: Seq<bool>| #[trigger]
        safe_scope(rows, edges, alt) && contains_requested(rows, ready, alt) ==> includes(alt, keep)
}

proof fn conclude(rows: Seq<ScopeRow>, edges: Seq<usize>, ready: Seq<bool>, keep: Seq<bool>)
    requires
        feasible(rows, edges, ready),
        safe_scope(rows, edges, keep),
        contains_requested(rows, ready, keep),
        needed(rows, edges, ready, keep),
    ensures
        minimal_scope(rows, edges, keep),
{
    assert forall|alt: Seq<bool>| #[trigger]
        safe_scope(rows, edges, alt) implies contains_requested(rows, alt, keep) by {
        assert forall|i: int|
            0 <= i < rows.len() && #[trigger] rows[i].requested && alt[i] implies keep[i] by {
            maximal(rows, edges, ready, alt, i);
        }
    }
    assert forall|alt: Seq<bool>| #[trigger]
        safe_scope(rows, edges, alt) && contains_requested(rows, keep, alt) implies includes(
        alt,
        keep,
    ) by {
        assert(contains_requested(rows, ready, alt));
    }
}

spec fn decided(
    rows: Seq<ScopeRow>,
    edges: Seq<usize>,
    ready: Seq<bool>,
    keep: Seq<bool>,
    i: int,
) -> bool {
    &&& ready[i] && rows[i].requested ==> keep[i]
    &&& keep[i] ==> available(edges, start(rows, i), rows[i].end as int, keep)
}

spec fn partial(
    rows: Seq<ScopeRow>,
    edges: Seq<usize>,
    ready: Seq<bool>,
    keep: Seq<bool>,
    cursor: int,
) -> bool {
    &&& keep.len() == rows.len()
    &&& includes(ready, keep)
    &&& needed(rows, edges, ready, keep)
    &&& forall|p: int| cursor <= p < rows.len() ==> #[trigger] decided(rows, edges, ready, keep, p)
}

proof fn extend(
    rows: Seq<ScopeRow>,
    edges: Seq<usize>,
    ready: Seq<bool>,
    before: Seq<bool>,
    cursor: int,
    i: int,
)
    requires
        feasible(rows, edges, ready),
        0 <= i < cursor <= rows.len(),
        ready[i],
        partial(rows, edges, ready, before, cursor),
        forall|alt: Seq<bool>| #[trigger]
            safe_scope(rows, edges, alt) && contains_requested(rows, ready, alt) ==> alt[i],
    ensures
        partial(rows, edges, ready, before.update(i, true), cursor),
{
    let keep = before.update(i, true);
    assert forall|alt: Seq<bool>| #[trigger]
        safe_scope(rows, edges, alt) && contains_requested(rows, ready, alt) implies includes(
        alt,
        keep,
    ) by {
        assert(includes(alt, before));
    }
    assert forall|p: int| cursor <= p < rows.len() implies #[trigger] decided(
        rows,
        edges,
        ready,
        keep,
        p,
    ) by {
        assert(decided(rows, edges, ready, before, p));
        assert(computed(rows, edges, ready, p));
        if keep[p] {
            assert forall|k: int| start(rows, p) <= k < rows[p].end implies keep[(
            #[trigger] edges[k]) as int] by {
                assert(edges[k] < p);
            }
        }
    }
}

/// A forward and reverse pass over the packed DAG. Time O(V+E), working
/// memory O(V). A corrupt row aborts the selection before changing state.
pub fn select_scope(rows: &[ScopeRow], edges: &[usize]) -> (result: Option<Vec<bool>>)
    ensures
        result.is_some() == scope_graph(rows@, edges@),
        match result {
            Some(keep) => minimal_scope(rows@, edges@, keep@),
            None => true,
        },
{
    let ready = eligible(rows, edges)?;
    assert(feasible(rows@, edges@, ready@));
    let mut keep = vec![false;rows.len()];
    let mut remaining = rows.len();
    assert(needed(rows@, edges@, ready@, keep@));
    while remaining > 0
        invariant
            remaining <= rows.len(),
            scope_graph(rows@, edges@),
            feasible(rows@, edges@, ready@),
            partial(rows@, edges@, ready@, keep@, remaining as int),
        decreases remaining,
    {
        let i = remaining - 1;
        let row = rows[i];
        assert(computed(rows@, edges@, ready@, i as int));
        if row.requested && ready[i] {
            proof {
                extend(rows@, edges@, ready@, keep@, remaining as int, i as int);
            }
            keep.set(i, true);
        }
        if keep[i] {
            let begin = if i == 0 {
                0usize
            } else {
                rows[i - 1].end
            };
            let mut k = begin;
            while k < row.end
                invariant
                    i + 1 == remaining <= rows.len(),
                    row == rows@[i as int],
                    begin == start(rows@, i as int),
                    begin <= k <= row.end <= edges.len(),
                    computed(rows@, edges@, ready@, i as int),
                    feasible(rows@, edges@, ready@),
                    partial(rows@, edges@, ready@, keep@, remaining as int),
                    keep@[i as int],
                    ready@[i as int],
                    available(edges@, begin as int, k as int, keep@),
                decreases row.end - k,
            {
                let d = edges[k];
                let ghost old = keep@;
                proof {
                    assert forall|alt: Seq<bool>| #[trigger]
                        safe_scope(rows@, edges@, alt) && contains_requested(
                            rows@,
                            ready@,
                            alt,
                        ) implies alt[d as int] by {
                        assert(includes(alt, keep@));
                        assert(alt[i as int]);
                    }
                    extend(rows@, edges@, ready@, keep@, remaining as int, d as int);
                }
                keep.set(d, true);
                assert forall|j: int| begin <= j <= k implies keep@[(
                #[trigger] edges@[j]) as int] by {
                    assert(edges@[j] < i);
                    if j < k {
                        assert(old[edges@[j] as int]);
                    }
                }
                k += 1;
            }
        }
        assert(decided(rows@, edges@, ready@, keep@, i as int));
        remaining = i;
    }
    proof {
        assert forall|i: int| 0 <= i < rows.len() && #[trigger] keep@[i] implies !rows@[i].skipped
            && available(edges@, start(rows@, i), rows@[i].end as int, keep@) by {
            assert(decided(rows@, edges@, ready@, keep@, i));
            assert(computed(rows@, edges@, ready@, i));
        }
        assert forall|i: int|
            0 <= i < rows.len() && #[trigger] rows@[i].requested && ready@[i] implies keep@[i] by {
            assert(decided(rows@, edges@, ready@, keep@, i));
        }
        conclude(rows@, edges@, ready@, keep@);
    }
    Some(keep)
}

} // verus!
