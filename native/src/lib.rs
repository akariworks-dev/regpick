//! Regpick's synchronous project engine. It has no terminal, signal handler,
//! JS runtime or transport. An embedding application supplies capabilities.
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
pub use paths::{LOCKFILE, canonical};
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

// The CLI and SDK follow the same release. A PR is tested on its merge
// with main, which can include a newer npm release than the branch tip.
#[derive(serde::Deserialize)]
struct Package<'a> {
    version: &'a str,
    #[serde(borrow)]
    engines: Engines<'a>,
}
#[derive(serde::Deserialize)]
struct Engines<'a> {
    node: &'a str,
}

fn package() -> Package<'static> {
    let mut pkg: Package<'static> =
        serde_json::from_str(include_str!("../../package.json")).expect("project package metadata");
    // Only the private preview packer sets this at compile time. The
    // launcher, SDK protocol and generated starters must agree on one ID.
    if let Some(version) = option_env!("REGPICK_PREVIEW_VERSION") {
        pkg.version = version;
    }
    pkg
}

pub fn version() -> &'static str {
    package().version
}
