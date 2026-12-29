//! Render observations at the edge. Presentation never supplies executable data.
pub mod create;
pub mod documents;
pub mod inspect;
pub mod list;
mod merge;
pub mod plan;
pub mod settings;
pub mod track;
pub mod typecheck;
pub mod validate;

use crate::cli::field;
use crate::packages::Packages;
use crate::plan::change::Change;
mod conflicts;
use crate::interaction::{DocumentAnswer, DocumentReview, FileIndex, FileSelection};
use crate::plan::installation::Prepared;
use crate::plan::request::{Kind, Request};
use conflicts::show_diff;
use std::collections::VecDeque;
fn required(packages: &Packages) -> String {
    packages.all().map(field).collect::<Vec<_>>().join(", ")
}
use crate::error::Result;
use crate::interaction::{Confirm, Interaction, Notice};
use crate::{output, prompt};

#[derive(Debug)]
pub struct Terminal;

impl Interaction for Terminal {
    fn notify(&self, notice: Notice<'_>) {
        match notice {
            Notice::Removal(report) => crate::cli::render_remove(report),
            Notice::Starter { kind, label, files } => {
                output::line!("Create {kind} project in {label}");
                for path in files {
                    output::line!("  + {path}");
                }
                output::line!(
                    "Uses regpick@{}. No dependencies will be installed.",
                    crate::version()
                );
            }
            Notice::Preview(request, plan, value) => plan::preview(request, plan, value),
            Notice::Documents(rows, diff) => documents::render(rows, diff),
            Notice::SavedBases(count) => output::line!("Saved merge bases: {count}"),
            Notice::Merged(path) => output::line!("Merged {}", field(path)),
            Notice::Cached(count) => output::line!("Saved private originals for {count} file(s)."),
            Notice::CacheFailure(message) => output::error!(
                "Could not cache private originals. {}",
                prompt::text(message)
            ),
            Notice::Warning(message) => output::line!("{}", prompt::text(message)),
            Notice::Detached(path) => {
                output::line!("No longer tracked, left on disk: {}", field(path))
            }
            Notice::Writing(path) => output::line!("{}", field(path)),
            Notice::Skipped(kind, removed) => {
                let label = if kind == Kind::Update {
                    "updates"
                } else {
                    "components"
                };
                output::line!("Skipped {label}: {}", prompt::label(&removed.join(", ")));
            }
            Notice::NoInstall(packages) => output::line!(
                "Skipped package installation (--no-install). Required packages: {}. Run regpick doctor to review undeclared dependencies.",
                required(packages)
            ),
            Notice::Offline => output::line!(
                "Offline mode skipped package installation. Run regpick doctor to review undeclared dependencies."
            ),
            Notice::UnlockFailure(message) => output::error!("{message}"),
            Notice::Recovering(name) => {
                output::line!("Previous incomplete operation detected. Recovering ({name})...")
            }
            Notice::ExternalFiles => output::line!(
                "Review files outside the project manually. Recovery leaves them in place."
            ),
            Notice::IncompletePackages => output::line!(
                "Component files and lockfile were saved. Dependency installation may be incomplete. Check your package manager before retrying."
            ),
            Notice::Recovered => output::line!("Recovery completed."),
            Notice::UnclaimedBases(total, head) => {
                let note = head
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "unknown".into());
                output::line!(
                    "Portable base files outside the current lockfile: {total}. Present in Git HEAD: {note}. Other revisions may need them. Review .regpick/bases before committing."
                );
            }
            Notice::ReviewRow(index, warning) => output::error!("Review row {index}: {warning}"),
            Notice::Setting {
                file,
                key,
                before,
                after,
            } => {
                output::line!("{}", field(&file.to_string_lossy()));
                output::line!("{key}: {before} → {after}");
            }
            Notice::Tracking(report) => track::render(report),
        }
    }

    fn confirm(&self, decision: Confirm) -> Result<()> {
        match decision {
            Confirm::Clean { bases, entries } => {
                if bases > 0 {
                    output::line!(
                        "This removes {bases} private merge originals. Use cache clean --http-only to keep them."
                    );
                }
                prompt::approve(
                    &format!("Delete {entries} cached entries for this project?"),
                    false,
                    "Cache cleanup cancelled.",
                )
            }
            Confirm::Remove => prompt::approve(
                "Remove the selected components and delete only the files marked for deletion?",
                false,
                "Removal cancelled.",
            ),
            Confirm::Create => {
                prompt::approve("Create these files?", false, "Project creation cancelled.")
            }
            Confirm::Documents => prompt::approve(
                "Apply these changes to shared CSS or JSON?",
                false,
                "Shared document changes cancelled.",
            ),
            Confirm::Reviewed(id) => prompt::approve(
                &format!("Apply reviewed plan {}?", hex::encode(id)),
                false,
                "Update cancelled.",
            ),
            Confirm::Add(count) => prompt::approve(
                &format!(
                    "Write {count} file{} as listed?",
                    if count == 1 { "" } else { "s" }
                ),
                true,
                "User cancelled",
            ),
            Confirm::Update => prompt::approve(
                "Apply the selected updates and update the lockfile?",
                false,
                "Update cancelled.",
            ),
            Confirm::Tracking => prompt::approve(
                "Save the verified registry originals and lock records?",
                false,
                "Tracking cancelled.",
            ),
            Confirm::Settings => prompt::approve(
                "Apply this configuration change?",
                false,
                "Configuration unchanged.",
            ),
        }
    }

    fn replace_config(&self, name: &str) -> bool {
        prompt::confirm(&format!("File {name} already exists. Overwrite?"), false).unwrap_or(false)
    }

    fn packages(&self, manager: &str, packages: &Packages) -> Result<bool> {
        output::line!("Required packages: {}", required(packages));
        prompt::confirm(&format!("Install dependencies using {manager}?"), true)
    }
    fn components(&self, options: &[(&str, &str)]) -> Result<Vec<usize>> {
        prompt::multiselect(
            "Which components would you like to install?",
            true,
            options.iter().copied(),
        )
    }
    fn updates(&self, updates: &[&Change], guided: bool) -> Result<Vec<usize>> {
        if guided {
            let mut merges = 0;
            let mut conflicts = 0;
            let mut missing = 0;
            for file in updates.iter().flat_map(|c| &c.files) {
                merges += usize::from(file.merged.is_some());
                conflicts += usize::from(file.conflict());
                missing += usize::from(file.issue == Some(crate::merge::Issue::MissingBase));
            }
            output::line!(
                "Available updates for {} component(s). {merges} automatic merge(s), {conflicts} file conflict(s).",
                updates.len()
            );
            if missing > 0 {
                output::line!(
                    "Missing verified originals for {missing} file(s). Run regpick doctor --bases to investigate before replacing local edits."
                );
            }
        }
        let labels = updates
            .iter()
            .map(|c| format!("{} ({})", c.item.name, c.source))
            .collect::<Vec<_>>();
        prompt::multiselect(
            "Select components to update, including their required dependencies",
            true,
            updates.iter().zip(&labels).map(|(change, name)| {
                let files = &change.files;
                let hint = if guided && files.iter().any(|f| f.conflict()) {
                    "Review file conflicts"
                } else if guided && files.iter().any(|f| f.merged.is_some()) {
                    "Includes automatic merges"
                } else {
                    ""
                };
                (name.as_str(), hint)
            }),
        )
    }
    fn files(
        &self,
        request: &Request<'_>,
        changes: &[Change],
        pending: &VecDeque<FileIndex>,
    ) -> Result<FileSelection> {
        conflicts::files(request, changes, pending)
    }
    fn document(&self, review: DocumentReview<'_>) -> Result<DocumentAnswer> {
        documents::ask(review)
    }
    fn review(&self, request: &Request<'_>, plan: &Prepared) -> Result<bool> {
        let mut changes = 0;
        let mut private = false;
        let mut writes = vec![];
        for change in plan.session.changes.iter().filter(|c| c.changed) {
            changes += 1;
            output::line!("{} ({})", field(&change.item.name), field(&change.source));
            for file in change.files.iter().filter(|f| f.writes()) {
                output::line!("  {} {}", file.action(), field(&file.path));
                private |= change.record.portable_bases != Some(true);
                writes.push(file);
            }
        }
        let mut options = vec![];
        if !writes.is_empty() {
            options.push(("diff", "Show planned file diffs", ""));
        }
        options.push(("cancel", "Cancel update", ""));
        if private {
            options.push((
                "save",
                "Apply and save private originals for future merges",
                "",
            ));
        }
        options.push((
            "apply",
            if private {
                "Apply without saving private originals"
            } else {
                "Apply update"
            },
            "",
        ));
        let question = format!(
            "Update {changes} component(s), write {} source file(s) and update the lockfile?",
            writes.len()
        );
        loop {
            match prompt::select(&question, &options)? {
                "diff" => {
                    for f in &writes {
                        show_diff(request, f)?;
                    }
                }
                "save" => return Ok(true),
                "apply" => return Ok(false),
                _ => return Err(prompt::cancelled("Update cancelled.")),
            }
        }
    }
}
