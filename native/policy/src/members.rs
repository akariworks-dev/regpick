//! Shared JSON properties and CSS declarations. A matching semantic
//! value alone is not evidence that the project authorized deletion.
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MemberAction {
    Create, Replace, Delete, KeepExisting, KeepModified, Preserve, Release, Share, Conflict,
}

#[derive(Clone, Copy, Debug)]
pub struct MemberDecision {
    pub action: MemberAction,
    pub managed: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct MemberFacts {
    pub previous: usize,
    pub proposed: usize,
    pub was_managed: bool,
    pub owner_added: bool,
    pub same_requirement: bool,
    pub present: bool,
    pub matches_old: bool,
    pub raw_unchanged: bool,
    pub matches_new: bool,
}

impl MemberFacts {
    pub open spec fn intact(self) -> bool {
        self.previous > 0 && self.was_managed && self.present && self.matches_old && self.raw_unchanged
    }

    pub open spec fn retained(self) -> bool {
        self.previous > 0 && self.proposed > 0 && self.same_requirement && !self.owner_added
    }
}

/// Automatic decisions only. A record can never silently take ownership
/// of an already-existing local value, even if it matches the proposal.
pub fn decide_member(f: MemberFacts) -> (d: MemberDecision)
    ensures
        (d.action == MemberAction::Delete) == (f.proposed == 0 && f.intact()),
        (d.action == MemberAction::Create) ==
            (f.proposed > 0 && f.previous == 0 && !f.present),
        (d.action == MemberAction::Replace) ==
            (f.proposed > 0 && !f.retained() && f.intact() && !f.matches_new),
        (d.action == MemberAction::Conflict) ==
            (f.proposed > 0 && !f.retained() && (f.previous > 0 || f.present)
                && !(f.present && f.matches_new) && !f.intact()),
        f.proposed == 0 ==> !d.managed,
        d.managed ==> (d.action == MemberAction::Create || (f.previous > 0 && f.was_managed)),
        d.action == MemberAction::Release ==> f.proposed < f.previous && f.proposed > 0,
        d.action == MemberAction::Share ==> f.intact() && f.matches_new && d.managed,
        (d.action == MemberAction::Create || d.action == MemberAction::Replace) ==> d.managed,
        d.action == MemberAction::KeepExisting ==> !d.managed,
{
    let managed = f.previous > 0 && f.was_managed;
    let intact = managed && f.present && f.matches_old && f.raw_unchanged;
    if f.proposed == 0 {
        let action = if intact { MemberAction::Delete }
            else if managed { MemberAction::KeepModified }
            else { MemberAction::KeepExisting };
        return MemberDecision { action, managed: false };
    }
    if f.previous == 0 && !f.present {
        return MemberDecision { action: MemberAction::Create, managed: true };
    }
    if f.previous > 0 && f.same_requirement && !f.owner_added {
        let action = if !f.present || !f.matches_old || (managed && !intact) {
            MemberAction::KeepModified
        } else if f.proposed < f.previous { MemberAction::Release }
        else { MemberAction::Preserve };
        return MemberDecision { action, managed };
    }
    if f.present && f.matches_new {
        return MemberDecision {
            action: if intact { MemberAction::Share } else { MemberAction::KeepExisting },
            managed: intact,
        };
    }
    if !intact {
        return MemberDecision { action: MemberAction::Conflict, managed: false };
    }
    MemberDecision { action: MemberAction::Replace, managed: true }
}

/// Explicit consent can replace a scalar. It cannot grant access to
/// a subtree or authorize creating missing parent objects.
pub fn resolve_member(accept: bool, present: bool, structured: bool, missing_parent: bool)
    -> (d: MemberDecision)
    ensures
        d.managed == (accept && !structured && !missing_parent),
        (d.action == MemberAction::KeepModified) == !accept,
        (d.action == MemberAction::Conflict) == (accept && (structured || missing_parent)),
        (d.action == MemberAction::Replace) == (d.managed && present),
        (d.action == MemberAction::Create) == (d.managed && !present),
        d.action != MemberAction::Delete,
{
    if !accept {
        MemberDecision { action: MemberAction::KeepModified, managed: false }
    } else if structured || missing_parent {
        MemberDecision { action: MemberAction::Conflict, managed: false }
    } else {
        MemberDecision {
            action: if present { MemberAction::Replace } else { MemberAction::Create },
            managed: true,
        }
    }
}

}
