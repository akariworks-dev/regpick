//! Decisions made from observed evidence. No filesystem, network or hashing here.
//! The same functions are compiled by Cargo and checked by Verus.
#![forbid(unsafe_code)]
use vstd::prelude::*;

verus! {

pub type Digest = [u8; 32];

pub fn same(left: &Digest, right: &Digest) -> (equal: bool)
    ensures equal == (*left == *right),
{
    let mut i = 0usize;
    while i < 32
        invariant
            i <= 32,
            forall |j: int| 0 <= j < i ==> left@[j] == right@[j],
        decreases 32 - i,
    {
        if left[i] != right[i] {
            return false;
        }
        i += 1;
    }
    assert(left@ =~= right@);
    assert(*left =~= *right);
    true
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status { Missing, Unknown, Clean, Modified }

pub fn status(expected: Option<Digest>, current: Option<Digest>) -> (s: Status)
    ensures
        (s == Status::Missing) == current.is_none(),
        (s == Status::Unknown) == (expected.is_none() && current.is_some()),
        (s == Status::Clean) == (expected.is_some() && current == expected),
        (s == Status::Modified) == (expected.is_some() && current.is_some() && current != expected),
{
    match (expected, current) {
        (_, None) => Status::Missing,
        (None, _) => Status::Unknown,
        (Some(old), Some(local)) => {
            if same(&old, &local) { Status::Clean } else { Status::Modified }
        }
    }
}

}

mod files;
pub use files::*;

mod transaction;
pub use transaction::*;

mod merge;
pub use merge::*;

mod edits;
pub use edits::*;

mod anchors;
pub use anchors::*;

mod tracking;
pub use tracking::*;

mod members;
pub use members::*;

mod review;
pub use review::*;

mod readiness;
pub use readiness::*;

mod paths;
pub use paths::*;

mod contact;
pub use contact::*;

mod subsequence;
pub use subsequence::*;

mod frontier;
pub use frontier::*;

mod cut;
pub use cut::*;

mod extreme;
pub use extreme::*;

mod distance;
pub use distance::*;

mod scripts;
pub use scripts::*;

mod consensus;
pub use consensus::*;

pub mod http;
pub mod scope;

mod three_way;
pub use three_way::*;

mod choices;
pub use choices::*;
