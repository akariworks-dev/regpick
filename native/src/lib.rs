//! Regpick's synchronous project engine. It has no terminal, signal handler,
//! JS runtime or transport. An embedding application supplies capabilities.
//!
//! Use [`Project`] to read, plan and explicitly apply a reviewed change.
//! A [`ProjectDraft`] asks for file or shared member decisions. Resume it
//! with [`ProjectDraft::resume`] and plan again. A [`ProjectReference`]
//! contains the complete request and answers, with no authority to write.
//!
//! # Plan an offline installation
//!
//! This example uses a temporary project and a local registry. It obtains
//! a reference without modifying the project. Real callers should present
//! the view and package execution details for approval before calling
//! [`Project::apply`]. The engine rechecks both under the project lock.
//!
//! ```
//! use regpick_core::{Execution, Operation, Plan, Project, ProjectPlan};
//!
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let dir = tempfile::tempdir()?;
//! std::fs::write(dir.path().join("ui.json"), r#"[{
//!     "name": "button", "files": [{"target": "button.ts", "content": "export {};"}]
//! }]"#)?;
//! let project = Project::open(dir.path(), true)?;
//! let plan = Plan::new(Operation::Add {
//!     registry: "ui.json".into(),
//!     components: vec!["button".into()],
//!     portable: Some(true),
//!     overwrite: None,
//!     save_base: None,
//!     review_documents: None,
//! });
//! let ProjectPlan::Ready { reference, execution, view } = project.plan(plan)? else {
//!     return Err("expected a ready installation".into());
//! };
//! assert!(matches!(execution, Execution::None));
//! assert_eq!(view["command"], "add");
//! assert_eq!(reference.version, 1);
//! assert!(!dir.path().join("button.ts").exists());
//! assert!(!dir.path().join(regpick_core::LOCKFILE).exists());
//! # Ok(())
//! # }
//! ```
//!
//! The API blocks the calling thread. Async hosts can use a blocking
//! worker and [`runtime::Cancellation::scope`]. Load executable project
//! code only after establishing trust and providing [`extensions::Extensions`].
#![forbid(unsafe_code)]
mod atomic;
mod bases;
mod cache;
mod config;
mod create;
mod documents;
pub mod error;
pub mod extensions;
mod graph;
mod hash;
mod history;
mod http;
mod imports;
mod inputs;
mod inspect;
pub mod interaction;
pub mod invocation;
mod json;
mod layout;
mod lock;
mod merge;
mod pack;
mod packages;
mod paths;
mod plan;
mod plugins;
mod prefix;
#[cfg(test)]
mod probes;
pub mod questions;
mod registry;
pub mod review;
pub mod runtime;
mod selection;
mod state;
mod transaction;

pub use hash::hash;
pub use http::Http;
pub use invocation::project::{Project, Query};
pub use packages::Execution;
pub use paths::{LOCKFILE, canonical, project_root};
pub use plan::conflicts::Answer;
pub use plan::project::{
    Decision, Operation, PackageConsent, PackageOutcome, Plan, ProjectDraft, ProjectPlan,
    ProjectReceipt, ProjectReference, Replay, Selection, Write, WriteConsent,
};
pub use plugins::fixtures as plugin_fixtures;
pub use transaction::PackageCommand;

/// Command-level operations. No module here interprets shell arguments.
pub mod commands {
    pub use crate::cache::run as cache;
    pub use crate::config::{
        init,
        settings::{SETTINGS, Settings, run as settings},
    };
    pub use crate::create::run as create;
    pub use crate::history::candidates;
    pub use crate::inspect::inspect;
    pub use crate::pack::pack;
    pub use crate::plan::{remove::run as remove, track::run as track, workflow::run as install};
    pub use crate::registry::{list, shadcn::discover, validate::validate};
    pub use crate::review::run as review;
    pub use crate::selection::{SHADCN, identifier, namespace, qualified};
}

#[cfg(feature = "test-support")]
#[doc(hidden)]
pub mod testing;

// The workspace, npm package and starter templates share one release.
// Only the private packer supplies a different build-time preview version.
#[derive(serde::Deserialize)]
struct Package<'a> {
    #[serde(borrow)]
    engines: Engines<'a>,
}
#[derive(serde::Deserialize)]
struct Engines<'a> {
    node: &'a str,
}

fn package() -> Package<'static> {
    serde_json::from_str(include_str!("../../package.json")).expect("project package metadata")
}

pub const fn version() -> &'static str {
    match option_env!("REGPICK_PREVIEW_VERSION") {
        Some(version) => version,
        None => env!("CARGO_PKG_VERSION"),
    }
}

#[test]
fn workspace_version_matches_the_public_api() {
    let source: serde_json::Value =
        serde_json::from_str(include_str!("../../package.json")).unwrap();
    assert_eq!(source["version"], env!("CARGO_PKG_VERSION"));
}
