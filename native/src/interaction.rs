//! The planner chooses which evidence needs presentation or approval.
//! An adapter sees only borrowed observations. It cannot change a plan,
//! replace a target or return an executable command.
pub use crate::documents::Resolution;
use crate::error::{Error, Result};
use crate::invocation::Invocation;
pub use crate::merge::Issue as MergeIssue;
pub use crate::packages::Issue as PackageIssue;
pub use crate::packages::Packages;
pub use crate::plan::change::{Change, File};
pub use crate::plan::request::Kind;
pub use regpick_merge::{Blocker, Conflict, LineChange, Locations, Review, Span};
use serde_json::Value;
use std::path::Path;

pub use crate::documents::Answer as DocumentAnswer;
pub use crate::plan::conflicts::{Answer as FileAnswer, Question as FileIndex};
use std::collections::VecDeque;

/// Display settings and access to a checked diff for this project.
/// The adapter cannot change the root used to read the original file.
pub struct ReviewContext<'a> {
    pub kind: Kind,
    pub explain: bool,
    pub check: bool,
    pub report_positions: bool,
    pub(crate) root: &'a Path,
}

impl ReviewContext<'_> {
    pub fn diff(&self, file: &File) -> Result<Option<String>> {
        crate::plan::preview::file_diff(self.root, file)
    }
}

/// Borrowed review data. Session inputs, the next lockfile, backup paths
/// and executable mutations stay private to the engine.
pub struct Proposal<'a> {
    pub id: Option<regpick_policy::Digest>,
    pub changes: &'a [Change],
    pub skipped: &'a [String],
    pub candidate: Option<&'a str>,
    pub external: &'a [Value],
    pub packages: &'a Packages,
    pub warnings: &'a [PackageIssue],
}

impl Proposal<'_> {
    pub fn changed(&self) -> impl Iterator<Item = &Change> {
        self.changes.iter().filter(|change| change.changed)
    }
}

/// Only an explicit application decision may advance a guided update.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewDecision {
    Cancel,
    Apply,
    ApplyAndCacheOriginals,
}

/// Interactive choice after approving the project. Skipping package
/// commands still permits file changes, unlike a denied SDK permission.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PackageChoice {
    Skip,
    Install,
}

pub enum FileSelection {
    Single(FileAnswer),
    Remaining(FileAnswer),
    /// Increasing, unique indices into the current pending queue.
    Group(Vec<usize>, FileAnswer),
}

/// The shared question defines available choices. Only a local interaction
/// receives scalar values for display, never a serializable SDK draft.
pub struct DocumentReview<'a> {
    pub question: &'a crate::documents::Question,
    pub path: &'a str,
    pub key: String,
    pub owners: Vec<&'a str>,
    pub structured: bool,
    pub local: Option<&'a str>,
    pub incoming: Option<String>,
}

pub enum Notice<'a> {
    Recovering(&'static str),
    ExternalFiles,
    IncompletePackages,
    Recovered,
    UnlockFailure(&'static str),
    UnclaimedBases(usize, Option<usize>),
    ReviewRow(usize, &'a str),
    Setting {
        file: &'a Path,
        key: &'a str,
        before: &'a str,
        after: &'a str,
    },
    Tracking(&'a Value),
    Removal(&'a Value),
    Starter {
        kind: &'a str,
        label: &'a str,
        files: Vec<&'a str>,
    },
    Preview(&'a ReviewContext<'a>, &'a Proposal<'a>, &'a Value),
    Documents(&'a [Value], bool),
    SavedBases(usize),
    Merged(&'a str),
    Cached(usize),
    CacheFailure(&'a str),
    Warning(&'a str),
    Detached(&'a str),
    Writing(&'a str),
    Skipped(Kind, &'a [String]),
    NoInstall(&'a Packages),
    Offline,
}

pub enum Confirm {
    Settings,
    Clean { bases: usize, entries: usize },
    Remove,
    Create,
    Tracking,
    Documents,
    Reviewed(regpick_policy::Digest),
    Add(usize),
    Update,
}

fn unavailable() -> Error {
    Error::validation("The operation requires an explicit decision.")
}

pub trait Interaction: std::fmt::Debug + Send + Sync {
    fn notify(&self, _notice: Notice<'_>) {}
    fn confirm(&self, _decision: Confirm) -> Result<()> {
        Err(unavailable())
    }
    fn review(&self, _request: &ReviewContext<'_>, _plan: &Proposal<'_>) -> Result<ReviewDecision> {
        Err(unavailable())
    }
    fn packages(&self, _manager: &str, _packages: &Packages) -> Result<PackageChoice> {
        Err(unavailable())
    }
    /// Return a nonempty selection of distinct zero-based indices.
    /// The planner preserves registry order regardless of click order.
    fn components(&self, _options: &[(&str, &str)]) -> Result<Vec<usize>> {
        Err(unavailable())
    }
    /// Select distinct indices into the displayed changes only. The
    /// planner restores dependencies after validating the selection.
    fn updates(&self, _options: &[&Change], _guided: bool) -> Result<Vec<usize>> {
        Err(unavailable())
    }
    fn files(
        &self,
        _request: &ReviewContext<'_>,
        _changes: &[Change],
        _pending: &VecDeque<FileIndex>,
    ) -> Result<FileSelection> {
        Err(unavailable())
    }
    fn document(&self, _review: DocumentReview<'_>) -> Result<DocumentAnswer> {
        Err(unavailable())
    }
    fn replace_config(&self, _name: &str) -> bool {
        false
    }
}

#[derive(Debug)]
struct Silent;
impl Interaction for Silent {}

impl Invocation {
    pub(crate) fn ui(&self) -> &dyn Interaction {
        self.interface.as_deref().unwrap_or(&Silent)
    }
}
