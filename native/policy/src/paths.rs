//! The caller resolves the logical name and the physical destination. Both
//! must belong to the project to qualify for automatic recovery.
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PathAccess { Project, External, Outside, Git, State }

pub fn path_access(
    logical_inside: bool,
    physical_inside: bool,
    git: bool,
    state: bool,
    allow_outside: bool,
) -> (access: PathAccess)
    ensures
        (access == PathAccess::Project) == (logical_inside && physical_inside && !git && !state),
        (access == PathAccess::External) == (
            (!logical_inside || !physical_inside) && allow_outside && !git && !state
        ),
        (git || state) ==> (access != PathAccess::Project && access != PathAccess::External),
        (access == PathAccess::Outside) == ((!logical_inside || !physical_inside) && !allow_outside),
{
    if (!logical_inside || !physical_inside) && !allow_outside { PathAccess::Outside }
    else if git { PathAccess::Git }
    else if state { PathAccess::State }
    else if logical_inside && physical_inside { PathAccess::Project }
    else { PathAccess::External }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum JournalTarget { Backup, Created, Manual, Invalid }

pub fn journal_target(external: bool, delete: bool, exists: bool) -> (entry: JournalTarget)
    ensures
        (entry == JournalTarget::Manual) == (external && !delete),
        (entry == JournalTarget::Invalid) == (delete && (external || !exists)),
        (entry == JournalTarget::Backup) == (!external && exists),
        (entry == JournalTarget::Created) == (!external && !exists && !delete),
        external ==> entry != JournalTarget::Backup && entry != JournalTarget::Created,
{
    if delete && (external || !exists) { JournalTarget::Invalid }
    else if external { JournalTarget::Manual }
    else if exists { JournalTarget::Backup }
    else { JournalTarget::Created }
}

}
