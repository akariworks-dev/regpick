//! Application inputs. Tokens, separators, option names and terminal
//! capabilities are interpreted by adapters before planning starts.
use crate::error::{Error, Result};
use std::path::PathBuf;
pub mod project;

use strum::VariantArray;

#[derive(
    Clone,
    Copy,
    Debug,
    Default,
    PartialEq,
    Eq,
    strum::Display,
    strum::EnumString,
    strum::IntoStaticStr,
    VariantArray,
)]
#[strum(serialize_all = "lowercase")]
pub enum Command {
    #[default]
    Help,
    Status,
    Doctor,
    List,
    Validate,
    Conflicts,
    Add,
    Update,
    Track,
    Remove,
    Cache,
    Review,
    Init,
    Config,
    Registry,
    Create,
    Completion,
    Pack,
    Demo,
}

impl Command {
    pub fn name(self) -> &'static str {
        self.into()
    }

    pub fn topics() -> impl Iterator<Item = Self> {
        Self::VARIANTS
            .iter()
            .copied()
            .filter(|&cmd| cmd != Self::Help)
    }

    pub fn previewable(self) -> bool {
        matches!(self, Self::Add | Self::Update | Self::Track | Self::Remove)
    }
}

#[derive(Default, Debug)]
pub struct Invocation {
    pub command: Command,
    pub extensions: crate::extensions::Extensions,
    pub interface: Option<std::sync::Arc<dyn crate::interaction::Interaction>>,
    pub root: PathBuf,
    pub words: Vec<String>,
    pub select: Vec<String>,
    pub exclude: Vec<String>,
    pub interactive: bool,
    pub guided: bool,
    pub bare: bool,
    /// The built-in offline walkthrough uses a temporary project.
    pub isolated: bool,
    pub approved: bool,
    pub preview: bool,
    pub machine: bool,
    pub cache: bool,
    pub offline: bool,
    pub all: bool,
    pub overwrite: bool,
    pub check: bool,
    pub diff: bool,
    pub explain: bool,
    pub typecheck: bool,
    pub portable: bool,
    pub merge: bool,
    pub bases: bool,
    pub no_install: bool,
    pub save_base: bool,
    pub no_save_base: bool,
    pub force: bool,
    pub http_only: bool,
    pub candidate: Option<String>,
    pub template: Option<String>,
    pub registry: Option<String>,
    pub format: Option<String>,
    pub from: Option<String>,
    pub expect_plan: Option<String>,
    pub tsconfig: Option<String>,
    pub max_rows: Option<std::num::NonZeroUsize>,
}

impl Invocation {
    pub(crate) fn validate(&self) -> Result<()> {
        crate::runtime::check()?;
        crate::paths::utf8(&self.root)?;
        if !self.root.is_absolute() {
            return Err(Error::validation("Expected an absolute project directory."));
        }
        if self.expect_plan.is_some() && self.command != Command::Update {
            return Err(Error::validation(
                "Only an update can apply a reviewed plan ID.",
            ));
        }
        Ok(())
    }

    pub(crate) fn preview_requested(&self) -> bool {
        self.preview || self.diff || self.typecheck || self.check || self.explain || self.bases
    }

    /// Also enforced for writers that do not use a project transaction.
    pub(crate) fn require_write(&self) -> Result<()> {
        if self.machine || self.preview_requested() || self.candidate.is_some() {
            return Err(Error::validation(
                "A read-only command cannot make changes.",
            ));
        }
        Ok(())
    }

    pub(crate) fn checkout(
        root: &std::path::Path,
        registry: &str,
        candidate: &std::path::Path,
        offline: bool,
    ) -> (Self, Self) {
        let readonly = |command| Self {
            command,
            root: root.into(),
            machine: true,
            ..Self::default()
        };
        let update = Self {
            merge: true,
            explain: true,
            typecheck: true,
            offline,
            registry: Some(registry.into()),
            candidate: Some(candidate.to_string_lossy().into_owned()),
            ..readonly(Command::Update)
        };
        (
            update,
            Self {
                bases: true,
                ..readonly(Command::Doctor)
            },
        )
    }

    /// The guided track workflow must pin a verified commit before writing.
    pub fn track_selection(&mut self, from: Option<&str>, storage: Option<&str>) {
        debug_assert_eq!(self.command, Command::Track);
        self.from = from.map(str::to_owned);
        if let Some(storage) = storage {
            self.preview = false;
            self.portable |= storage == "portable";
        }
    }
}
