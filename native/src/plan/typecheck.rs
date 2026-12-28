//! Type checking is a read-only observation of the proposed writes. Never
//! reconstruct files from a diff or invoke an installer to complete a plan.
use super::installation::Prepared;
use super::request::Request;
use crate::cli::field;
use crate::output;
use crate::transaction::Mutation;
use path_clean::PathClean;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
struct Before<'a> {
    hash: Option<String>,
    resolved: &'a Path,
}

#[derive(Serialize)]
struct Source<'a> {
    id: PathBuf,
    before: Before<'a>,
    content: &'a str,
}

#[derive(Serialize)]
struct Check<'a> {
    method: &'static str,
    cwd: &'a Path,
    config: &'a str,
    sources: Vec<Source<'a>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Diagnostic {
    code: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    column: Option<u64>,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Reply {
    Incomplete {
        reason: String,
    },
    Passed {
        checked_files: usize,
        diagnostic_count: usize,
        diagnostics: Vec<Diagnostic>,
    },
    Failed {
        checked_files: usize,
        diagnostic_count: usize,
        diagnostics: Vec<Diagnostic>,
    },
}

impl Reply {
    fn valid(&self, count: usize) -> bool {
        match self {
            Self::Incomplete { reason } => !reason.is_empty(),
            Self::Passed {
                checked_files,
                diagnostic_count,
                diagnostics,
            } => *checked_files == count && *diagnostic_count == 0 && diagnostics.is_empty(),
            Self::Failed {
                checked_files,
                diagnostic_count,
                diagnostics,
            } => {
                *checked_files == count
                    && *diagnostic_count > 0
                    && diagnostics.len() == (*diagnostic_count).min(20)
            }
        }
    }
}

fn incomplete(reason: &str) -> Value {
    json!({"status":"incomplete","reason":reason})
}

pub fn check(request: &Request<'_>, plan: &Prepared) -> Value {
    let session = &plan.session;
    if !session.skipped.is_empty() {
        return incomplete("Review skipped files first.");
    }
    if let Some(reason) = session.reason(request) {
        return if reason == "no_updates" {
            json!({"status":"no_changes"})
        } else {
            incomplete("No components were selected for checking.")
        };
    }
    if session
        .changes
        .iter()
        .filter(|c| c.changed)
        .flat_map(|c| &c.files)
        .any(|f| f.conflict())
    {
        return incomplete("Resolve file conflicts first.");
    }
    if plan.resolution.packages.all().next().is_some() {
        return incomplete("Prepare the proposed dependencies before checking types.");
    }
    if plan
        .targets
        .iter()
        .any(|t| t.resource == "json" && matches!(t.mutation, Mutation::Write(_)))
    {
        return incomplete("A JSON document would change. Check this plan in a separate project.");
    }
    let root = &request.args.root;
    let mut sources = Vec::new();
    for target in &plan.targets {
        let Mutation::Write(content) = &target.mutation else {
            continue;
        };
        if target.resource != "file" {
            continue;
        }
        let extension = target
            .path
            .rsplit_once('.')
            .map(|(_, e)| e.to_ascii_lowercase());
        match extension.as_deref() {
            Some("css") => continue,
            Some("ts" | "tsx" | "mts" | "cts") => {}
            _ => return incomplete("Only TypeScript plans with optional CSS files are supported."),
        }
        sources.push(Source {
            id: root.join(&target.path).clean(),
            before: Before {
                hash: target.before.map(hex::encode),
                resolved: &target.resolved,
            },
            content,
        });
    }
    if sources.is_empty() {
        return incomplete("No TypeScript writes to check.");
    }
    let input = Check {
        method: "typecheck",
        cwd: root,
        config: request.args.tsconfig.as_deref().unwrap_or("tsconfig.json"),
        sources,
    };
    match request
        .args
        .extensions
        .start(root)
        .and_then(|mut host| host.call::<Reply>(&input))
    {
        Ok(reply) if reply.valid(input.sources.len()) => json!(reply),
        _ => incomplete(
            "Cannot run the TypeScript adapter. Check Node.js and the Regpick installation.",
        ),
    }
}

pub fn render(result: &Value) {
    match result["status"].as_str() {
        Some("no_changes") => output::line!(
            "TypeScript check skipped. No changes proposed. Run your project's type check for local edits."
        ),
        Some(status @ ("passed" | "failed")) => {
            output::line!(
                "TypeScript check {status}. Proposed files checked in memory: {}. Diagnostics: {}.",
                result["checkedFiles"],
                result["diagnosticCount"]
            );
            for d in result["diagnostics"].as_array().into_iter().flatten() {
                if let Some(path) = d["file"].as_str() {
                    output::text(format_args!(
                        "{}:{}:{} ",
                        field(path),
                        d["line"],
                        d["column"]
                    ));
                }
                output::line!("TS{}", d["code"]);
            }
        }
        _ => {}
    }
}
