//! Manual answers are capabilities for one active question. Accepting a
//! file never implies permission to apply the resulting project plan.
use crate::Action;
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FileChoice {
    Local,
    Registry,
    Skip,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct FileResolution {
    pub action: Action,
    pub declined: usize,
    pub detach: bool,
    pub skip: bool,
}

/// A skipped component retains its unresolved marker until graph pruning.
/// A declined, previously untracked path never becomes an owned file.
pub fn resolve_file(
    choice: FileChoice,
    pending: bool,
    existing_component: bool,
    untracked: bool,
    present: bool,
    declined: usize,
    total: usize,
) -> (reply: Option<FileResolution>)
    ensures
        reply.is_some() == (pending && declined < total),
        match reply {
            None => true,
            Some(d) => {
                &&& d.declined <= total
                &&& d.declined == declined + if choice == FileChoice::Local {
                    1int
                } else {
                    0int
                }
                &&& d.detach == (choice == FileChoice::Local && untracked)
                &&& d.skip == (choice == FileChoice::Skip || (choice == FileChoice::Local
                    && !existing_component && d.declined == total))
                &&& (d.action == Action::Conflict) == (choice == FileChoice::Skip)
                &&& (d.action == Action::Preserve) == (choice == FileChoice::Local)
                &&& (d.action == Action::Create) == (choice == FileChoice::Registry && !present)
                &&& (d.action == Action::Replace) == (choice == FileChoice::Registry && present)
                &&& (d.action == Action::Create || d.action == Action::Replace) ==> !d.skip
                    && !d.detach
            },
        },
{
    if !pending || declined >= total {
        return None;
    }
    let d = match choice {
        FileChoice::Skip => FileResolution {
            action: Action::Conflict,
            declined,
            detach: false,
            skip: true,
        },
        FileChoice::Local => FileResolution {
            action: Action::Preserve,
            declined: declined + 1,
            detach: untracked,
            skip: !existing_component && declined + 1 == total,
        },
        FileChoice::Registry => FileResolution {
            action: if present {
                Action::Replace
            } else {
                Action::Create
            },
            declined,
            detach: false,
            skip: false,
        },
    };
    Some(d)
}

pub fn member_permissions(disagreement: bool, structured: bool, missing_parent: bool) -> (allowed: (
    bool,
    bool,
))
    ensures
        allowed.0 == !disagreement,
        allowed.1 == (!disagreement && !structured && !missing_parent),
        allowed.1 ==> allowed.0,
        disagreement ==> !allowed.0 && !allowed.1,
{
    let local = !disagreement;
    (local, local && !structured && !missing_parent)
}

} // verus!
