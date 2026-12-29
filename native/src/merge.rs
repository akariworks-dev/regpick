//! Translate source availability and text conflicts into the v1 project
//! protocol. Keep terminal vocabulary outside the text algorithm.
pub use regpick_merge::Locations;
use regpick_merge::{Blocker, Conflict, Review};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Issue {
    Untracked,
    Deleted,
    MissingBase,
    Text(Conflict),
}

impl Issue {
    pub fn name(self) -> &'static str {
        match self {
            Self::Untracked => "untracked",
            Self::Deleted => "deleted",
            Self::MissingBase => "missing_base",
            Self::Text(Conflict::Unsupported) => "unsupported",
            // Preserve the v1 discriminator and the identity of legacy decisions.
            Self::Text(Conflict::TooLarge | Conflict::TooComplex) => "too_large",
            Self::Text(Conflict::Overlap) => "overlap",
        }
    }

    pub fn limit(self) -> Option<&'static str> {
        match self {
            Self::Text(Conflict::TooLarge) => Some("size"),
            Self::Text(Conflict::TooComplex) => Some("complexity"),
            _ => None,
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::Untracked => "file was never tracked",
            Self::Deleted => "file was deleted locally",
            Self::MissingBase => "no verified merge base",
            Self::Text(Conflict::Unsupported) => "expected UTF-8 text",
            Self::Text(Conflict::TooLarge) => "merge size limit exceeded",
            Self::Text(Conflict::TooComplex) => "merge edit limit exceeded",
            Self::Text(Conflict::Overlap) => "overlapping edits",
        }
    }

    pub fn guidance(self) -> &'static str {
        match self {
            Self::Untracked => "Check who owns each untracked file before replacing it.",
            Self::Deleted => {
                "Confirm whether the local deletion was intentional before restoring the file."
            }
            Self::MissingBase => {
                "Run regpick doctor --bases and recover the verified originals before merging."
            }
            Self::Text(Conflict::Unsupported) => {
                "Compare the original and incoming files with a tool that supports their encoding."
            }
            Self::Text(Conflict::TooLarge) => "Review files above the merge limit separately.",
            Self::Text(Conflict::TooComplex) => "Review extensive edits separately.",
            Self::Text(Conflict::Overlap) => {
                "Compare the overlapping edits with --diff and reconcile them manually."
            }
        }
    }
}

pub fn overlap_reason(review: Option<&Review>) -> &'static str {
    let Some(review) = review else {
        return "ambiguous alignment";
    };
    let first = review.sites[0].kind;
    if review.sites.iter().any(|site| site.kind != first) {
        "multiple conflicts"
    } else {
        match first {
            Blocker::Overlap => "overlapping edits",
            Blocker::Adjacent => "adjacent edits",
            Blocker::Insertion => "same insertion point",
            Blocker::Ambiguous => "ambiguous alignment",
        }
    }
}

type Outcome = (Result<String, Issue>, Option<Box<Locations>>);

pub fn analyze(
    base: &str,
    local: &str,
    incoming: &str,
    report: bool,
) -> Result<Outcome, regpick_merge::Aborted> {
    let analysis = regpick_merge::analyze(base, local, incoming, report)?;
    let locations = analysis.locations.map(Box::new);
    Ok((analysis.result.map_err(Issue::Text), locations))
}
