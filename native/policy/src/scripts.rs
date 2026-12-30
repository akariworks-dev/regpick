//! Select the same alternatives used for merge and review. For equal
//! lengths, a shortest positional script suffices. Otherwise the merge
//! must also agree with the stable-anchor interpretation.
use crate::{Edit, MatchCount, SearchBudget, longest_length, positional_edits, stable_edits};
use vstd::prelude::*;

verus! {

pub open spec fn alternatives(
    a: Seq<u32>,
    b: Seq<u32>,
    scripts: Seq<Vec<Edit>>,
    limit: int,
    n: int,
) -> bool {
    let equal = a.len() == b.len();
    let positional = if equal {
        crate::differences(a, b, a.len() as int)
    } else {
        0nat
    };
    let shortest = equal && positional == a.len() - n;
    &&& crate::exact(a, b, n)
    &&& a.len() + b.len() - 2 * n <= limit
    &&& scripts.len() == if equal && !shortest {
        2int
    } else {
        1int
    }
    &&& forall|i: int|
        0 <= i < scripts.len() ==> crate::composition(a, #[trigger] scripts[i]@, Seq::empty(), None)
            == Some(b)
    &&& equal ==> scripts[0].len() == positional && 2 * positional <= limit
    &&& !shortest ==> exists|p: Seq<(usize, usize)>, q: Seq<(usize, usize)>| #[trigger]
        crate::stable_script(a, b, scripts.last()@, p, q) && p.len() == n
}

proof fn one_sided(a: Seq<u32>, b: Seq<u32>, edits: Seq<Edit>, n: int)
    requires
        n <= a.len(),
        n <= b.len(),
        exists|p: Seq<(usize, usize)>, q: Seq<(usize, usize)>| #[trigger]
            crate::stable_script(a, b, edits, p, q) && p.len() == n,
    ensures
        crate::exact(a, b, n),
{
    let (p, q) = choose|p: Seq<(usize, usize)>, q: Seq<(usize, usize)>| #[trigger]
        crate::stable_script(a, b, edits, p, q) && p.len() == n;
    if n > 0 {
        assert(crate::matching_pair(a, b, p, n - 1));
    }
    assert(crate::fits(a, b, a.len() - n, b.len() - n, p));
}

pub open spec fn selected(a: Seq<u32>, b: Seq<u32>, scripts: Seq<Vec<Edit>>, limit: int) -> bool {
    exists|m: int| #[trigger] alternatives(a, b, scripts, limit, m)
}

proof fn certify(a: Seq<u32>, b: Seq<u32>, scripts: Seq<Vec<Edit>>, limit: int, n: int)
    requires
        alternatives(a, b, scripts, limit, n),
    ensures
        selected(a, b, scripts, limit),
{
}

pub fn edit_scripts<'a, B: SearchBudget>(
    a: &[u32],
    b: &'a [u32],
    limit: usize,
    budget: &B,
) -> (result: Option<Vec<Vec<Edit<'a>>>>)
    ensures
        match result {
            Some(choices) => selected(a@, b@, choices@, limit as int),
            None => true,
        },
{
    let mut scripts = Vec::new();
    if a.len() != b.len() {
        let short = if a.len() < b.len() {
            a.len()
        } else {
            b.len()
        };
        if a.len() - short > limit || b.len() - short > limit {
            return None;
        }
        // Linear fast path for pure insertion or deletion, even on repeats.

        if let Some(edits) = stable_edits(a, b, short, budget) {
            proof {
                one_sided(a@, b@, edits@, short as int);
            }
            scripts.push(edits);
            assert(scripts@.last()@ == edits@);
            proof {
                certify(a@, b@, scripts@, limit as int, short as int);
            }
            return Some(scripts);
        }
    }
    let MatchCount::Found(n) = longest_length(a, b, limit, budget) else {
        return None;
    };
    if a.len() == b.len() {
        let replacements = positional_edits(a, b, limit / 2)?;
        let shortest = replacements.len() == a.len() - n;
        scripts.push(replacements);
        if shortest {
            proof {
                certify(a@, b@, scripts@, limit as int, n as int);
            }
            return Some(scripts);
        }
    }
    let stable = stable_edits(a, b, n, budget)?;
    scripts.push(stable);
    assert(scripts@.last()@ == stable@);
    proof {
        certify(a@, b@, scripts@, limit as int, n as int);
    }
    Some(scripts)
}

} // verus!
