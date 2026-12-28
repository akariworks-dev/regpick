//! Reconstruct the entire operation under the project lock. Only this
//! entry point can create an Approval. A reference never carries executable
//! targets, plugin values, manager commands or the right to run them.
use super::contract::{Decision, Operation, Plan};
use crate::error::{Error, Result};
use crate::hash;
use crate::invocation::project::Project;
use crate::lock::ProjectLock;
use crate::packages::Execution;
use crate::paths::{JOURNAL, metadata};
use crate::transaction::PackageIo;
use regpick_policy::{Digest, WriteAction, reviewed_write};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Write {
    reference: Reference,
    consent: Consent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    version: u8,
    request: Operation,
    answers: Vec<Decision>,
    plan_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Consent {
    project: bool,
    packages: Packages,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Packages {
    Allow,
    Deny,
}

pub(crate) struct Approval<'a> {
    lock: &'a ProjectLock,
    expected: Digest,
    consent: Consent,
}

impl Approval<'_> {
    pub fn commit(
        &self,
        id: Option<Digest>,
        execution: &Execution,
        apply: impl FnOnce(&ProjectLock, Option<PackageIo>) -> Result<()>,
    ) -> Result<Value> {
        let action = reviewed_write(
            self.expected,
            id,
            self.consent.project,
            matches!(execution, Execution::Install { .. }),
            matches!(self.consent.packages, Packages::Allow),
        );
        let permission = match action {
            WriteAction::Stale => return Ok(super::stale()),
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
            Execution::None => "none",
            Execution::Offline => "deferred",
            Execution::Install { .. } => "installed",
        };
        Ok(json!({"status":"applied","planId":hex::encode(self.expected),"packages":packages}))
    }
}

pub(crate) fn write(project: &Project, submission: Write) -> Result<Value> {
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
    let root = &project.root;
    let lock = ProjectLock::acquire(root)?;
    let result = (|| {
        lock.verify()?;
        // Never recover as a side effect of a reviewed SDK write, even if
        // the journal is unreadable or comes from an older CLI.
        if metadata(&root.join(JOURNAL))?.is_some() {
            return Ok(json!({"status":"recovery_required"}));
        }
        let approval = Approval {
            lock: &lock,
            expected,
            consent,
        };
        super::evaluate(project, plan, Some(&approval))
    })();
    match lock.finish(result) {
        Err(error) if error.is_package_failure() => Ok(json!({
            "status":"packages_failed","planId":reference.plan_id,"error":error
        })),
        outcome => outcome,
    }
}
