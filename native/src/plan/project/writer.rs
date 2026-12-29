//! Reconstruct the entire operation under the project lock. Only this
//! entry point can create an Approval. A reference never carries executable
//! targets, plugin values, manager commands or the right to run them.
use super::{Evaluation, Plan, ProjectReference};
use crate::error::{Error, Result};
use crate::hash;
use crate::invocation::project::Project;
use crate::lock::ProjectLock;
use crate::packages::Execution;
use crate::paths::{JOURNAL, metadata};
use crate::transaction::PackageIo;
use regpick_policy::{Digest, WriteAction, reviewed_write};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Write {
    pub reference: ProjectReference,
    pub consent: WriteConsent,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(deny_unknown_fields)]
pub struct WriteConsent {
    pub project: bool,
    pub packages: PackageConsent,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum PackageConsent {
    Allow,
    Deny,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PackageOutcome {
    None,
    Deferred,
    Installed,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ProjectReceipt {
    Applied {
        plan_id: String,
        packages: PackageOutcome,
    },
    Stale,
    RecoveryRequired,
    PackagesFailed {
        plan_id: String,
        error: Error,
    },
}

pub(super) struct Approval<'a> {
    lock: &'a ProjectLock,
    expected: Digest,
    consent: WriteConsent,
}

impl Approval<'_> {
    pub fn commit(
        &self,
        id: Option<Digest>,
        execution: &Execution,
        apply: impl FnOnce(&ProjectLock, Option<PackageIo>) -> Result<()>,
    ) -> Result<Evaluation> {
        let action = reviewed_write(
            self.expected,
            id,
            self.consent.project,
            matches!(execution, Execution::Install { .. }),
            matches!(self.consent.packages, PackageConsent::Allow),
        );
        let permission = match action {
            WriteAction::Stale => return Ok(Evaluation::Stale),
            WriteAction::Denied => {
                return Err(Error::validation(
                    "Package installation was not approved. Nothing was applied.",
                ));
            }
            WriteAction::ProjectOnly => None,
            WriteAction::WithPackages => Some(PackageIo::Isolated),
        };
        self.lock.idle()?;
        apply(self.lock, permission)?;
        let packages = match execution {
            Execution::None => PackageOutcome::None,
            Execution::Offline => PackageOutcome::Deferred,
            Execution::Install { .. } => PackageOutcome::Installed,
        };
        Ok(Evaluation::Written(ProjectReceipt::Applied {
            plan_id: hex::encode(self.expected),
            packages,
        }))
    }
}

pub(crate) fn write(project: &Project, submission: Write) -> Result<ProjectReceipt> {
    let Write { reference, consent } = submission;
    let invalid = || Error::validation("Invalid project request, answers or consent.");
    let expected = hash::parse(&reference.plan_id).ok_or_else(invalid)?;
    if reference.version != 1 || !consent.project {
        return Err(invalid());
    }
    let plan = Plan {
        request: reference.request,
        answers: reference.answers,
        resume: None,
        display: Default::default(),
    };
    let args = plan.arguments(project)?;
    let root = &project.root;
    let lock = ProjectLock::acquire(root)?;
    let result = (|| {
        lock.verify()?;
        // Never recover as a side effect of a reviewed SDK write, even if
        // the journal is unreadable or comes from an older CLI.
        if metadata(&root.join(JOURNAL))?.is_some() {
            return Ok(ProjectReceipt::RecoveryRequired);
        }
        let approval = Approval {
            lock: &lock,
            expected,
            consent,
        };
        match super::evaluate(args, plan, Some(&approval))? {
            Evaluation::Stale => Ok(ProjectReceipt::Stale),
            Evaluation::Written(receipt) => Ok(receipt),
            Evaluation::Preview(_) => Err(Error::validation("The operation still needs review.")),
        }
    })();
    match lock.finish(result) {
        Err(error) if error.is_package_failure() => Ok(ProjectReceipt::PackagesFailed {
            plan_id: reference.plan_id,
            error,
        }),
        outcome => outcome,
    }
}
