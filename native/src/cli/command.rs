//! Every accepted command has a corresponding dispatch arm and option set.
//! The spellings are shared by the parser, JSON reports and help suggestions.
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

    pub fn options(self) -> &'static [&'static str] {
        match self {
            Self::Help | Self::Completion | Self::Demo => &[],
            Self::Status => &["json"],
            Self::Doctor => &["json", "bases"],
            Self::List => &["json", "cache", "offline"],
            Self::Validate => &["json", "cache", "offline", "format", "registry", "select"],
            Self::Conflicts => &["json", "offline", "check", "registry", "exclude", "merge"],
            Self::Add => &[
                "yes",
                "all",
                "dry-run",
                "json",
                "diff",
                "typecheck",
                "tsconfig",
                "cache",
                "offline",
                "no-install",
                "save-base",
                "no-save-base",
                "portable",
                "overwrite",
                "select",
            ],
            Self::Update => &[
                "yes",
                "all",
                "dry-run",
                "json",
                "diff",
                "typecheck",
                "tsconfig",
                "cache",
                "offline",
                "no-install",
                "save-base",
                "portable",
                "overwrite",
                "merge",
                "expect-plan",
                "candidate",
                "check",
                "explain",
                "registry",
                "exclude",
            ],
            Self::Track => &[
                "yes", "dry-run", "json", "diff", "bases", "portable", "from", "offline", "cache",
            ],
            Self::Remove => &["yes", "dry-run", "json", "registry"],
            Self::Cache => &["json", "yes", "http-only"],
            Self::Review => &["candidate", "offline", "check", "format", "max-rows"],
            Self::Init => &["yes", "force"],
            Self::Config | Self::Registry => &["yes", "dry-run"],
            Self::Create => &["type", "dry-run", "yes"],
            Self::Pack => &["force", "format", "registry", "select"],
        }
    }
}
