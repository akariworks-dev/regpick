//! A completed check can request a nonzero exit without failing to produce
//! a valid result. Keep the terminal explanation out of the JSON envelope.
use super::{Command, Invocation, count};
use crate::output;
use crate::prompt;
use serde_json::Value;
use std::process::ExitCode;

pub enum Verdict {
    Success,
    NeedsReview,
    Failed(String),
}

impl Verdict {
    pub fn command(args: &Invocation, report: &Value) -> Self {
        let changes = || report["components"].as_array().map_or(0, Vec::len);
        let issues = || report["issues"].as_array().map_or(0, Vec::len);
        match args.command {
            Command::Conflicts if args.check && report["total"] != 0 => Self::NeedsReview,
            Command::Update if args.candidate.is_some() && report["reason"] == "no_components" =>
                Self::Failed("The candidate could not be assessed without tracked components.".into()),
            Command::Add | Command::Update if report["typecheck"]["status"] == "failed" =>
                Self::Failed("The proposed project has TypeScript errors.".into()),
            Command::Add | Command::Update if report["typecheck"]["status"] == "incomplete" =>
                Self::Failed(format!("TypeScript check incomplete. {}", report["typecheck"]["reason"].as_str().unwrap_or_default())),
            Command::Update if args.check && report["status"] == "updates_available" => {
                let conflicts = report["components"].as_array().into_iter().flatten()
                    .any(|c| c["files"]["conflicts"].as_u64().unwrap_or_default() > 0);
                let advice = if conflicts { "" } else { " Review update --diff before applying changes." };
                Self::Failed(format!("Updates available for {}.{advice}", count(changes(), "component")))
            }
            Command::Track if report["status"] == "unverified" =>
                Self::Failed("Could not verify every original. Supply the installation commit and matching registry files.".into()),
            command @ (Command::Doctor | Command::Validate) if issues() > 0 => {
                let noun = if command == Command::Validate { "registry issue" } else { "project issue" };
                Self::Failed(format!("Found {}. Review the entries above.", count(issues(), noun)))
            }
            _ => Self::Success,
        }
    }

    pub fn finish(self, json: bool) -> ExitCode {
        match self {
            Self::Success => ExitCode::SUCCESS,
            Self::NeedsReview => ExitCode::from(2),
            Self::Failed(message) => {
                if !json {
                    output::error!("[ValidationError] {}", prompt::text(&message));
                }
                ExitCode::FAILURE
            }
        }
    }
}
