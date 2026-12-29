//! Build the same command inputs from SDK values without parsing argv.
//! A name or path can never inject a flag. The selector for a write is
//! deliberately absent, including for add, track, update and remove.
use super::{Command, Invocation};
use crate::error::{Error, Result};
use crate::extensions::Extensions;
use crate::plan::project::{
    self, ConflictRequest, Plan, ProjectPlan, ProjectReceipt, ProjectReference, WriteConsent,
};
use crate::{inspect, plan, registry};
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;

use crate::json::{name, present};

/// Check proposed writes with the default tsconfig or a specific file.
/// Omit this option to skip the compiler entirely.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Typecheck {
    Default,
    Project(String),
}

fn typecheck<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Typecheck>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Setting {
        Enabled(bool),
        Project(String),
    }
    Ok(match Setting::deserialize(d)? {
        Setting::Enabled(false) => None,
        Setting::Enabled(true) => Some(Typecheck::Default),
        Setting::Project(file) => Some(Typecheck::Project(file)),
    })
}

/// Options for a read-only update query. Candidates and typechecking
/// cannot be supplied to a reviewed [update](crate::Update).
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct UpdatePreview {
    #[serde(deserialize_with = "present")]
    pub registry: Option<String>,
    #[serde(deserialize_with = "present")]
    pub components: Option<Vec<String>>,
    pub exclude: Vec<String>,
    pub merge: bool,
    pub portable: bool,
    pub overwrite: bool,
    pub diff: bool,
    pub explain: bool,
    #[serde(deserialize_with = "present")]
    pub candidate: Option<String>,
    #[serde(deserialize_with = "typecheck")]
    pub typecheck: Option<Typecheck>,
}

/// Each command accepts only its own inputs. In particular no query
/// contains consent, a plan ID or a switch to enable writing.
#[derive(Debug, Deserialize)]
#[serde(
    remote = "Self",
    tag = "command",
    content = "options",
    rename_all = "lowercase",
    deny_unknown_fields
)]
pub enum Query {
    Status {},
    Doctor {
        #[serde(default)]
        bases: bool,
    },
    List {
        #[serde(default, deserialize_with = "present")]
        source: Option<String>,
    },
    Validate {
        source: String,
        #[serde(default, deserialize_with = "present")]
        registry: Option<String>,
        #[serde(default, deserialize_with = "present")]
        format: Option<String>,
        #[serde(default, deserialize_with = "present")]
        components: Option<Vec<String>>,
    },
    Add {
        registry: String,
        components: Vec<String>,
        #[serde(default)]
        portable: bool,
        #[serde(default)]
        overwrite: bool,
        #[serde(default)]
        diff: bool,
        #[serde(default, deserialize_with = "typecheck")]
        typecheck: Option<Typecheck>,
    },
    Track {
        registry: String,
        components: Vec<String>,
        #[serde(default, deserialize_with = "present")]
        from: Option<String>,
        #[serde(default)]
        portable: bool,
        #[serde(default)]
        diff: bool,
        #[serde(default)]
        bases: bool,
    },
    Update(UpdatePreview),
    Candidate(UpdatePreview),
    Remove {
        #[serde(default, deserialize_with = "present")]
        registry: Option<String>,
        components: Vec<String>,
    },
}

impl<'de> Deserialize<'de> for Query {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        use serde::de::Error as _;
        // An adjacently tagged enum also accepts object tags. Preserve
        // duplicate-key rejection when checking the two fields up front.
        let crate::json::Unique(input) = crate::json::Unique::deserialize(d)?;
        if !input["command"].is_string() || !input["options"].is_object() {
            return Err(D::Error::custom("Expected a query command and options."));
        }
        Query::deserialize(input).map_err(D::Error::custom)
    }
}

fn selection(components: Vec<String>) -> Result<Vec<String>> {
    if components.is_empty() {
        return Err(Error::validation("Expected at least one component."));
    }
    Ok(unique(components))
}

fn unique(names: Vec<String>) -> Vec<String> {
    names
        .into_iter()
        .collect::<indexmap::IndexSet<_>>()
        .into_iter()
        .collect()
}

impl Query {
    pub(crate) fn arguments(self, project: &Project) -> Result<Invocation> {
        let mut args = Invocation {
            root: project.root.clone(),
            extensions: project.extensions,
            machine: true,
            offline: project.network == Network::Offline,
            ..Invocation::default()
        };
        let mut check = None;
        let candidate_required = matches!(self, Self::Candidate(_));
        args.command = match self {
            Self::Status {} => Command::Status,
            Self::Doctor { bases } => {
                args.bases = bases;
                Command::Doctor
            }
            Self::List { source } => {
                args.words.extend(source);
                Command::List
            }
            Self::Validate {
                source,
                format,
                registry,
                components,
            } => {
                if format.as_deref() != Some("shadcn")
                    && (format.is_some() || registry.is_some() || components.is_some())
                {
                    return Err(Error::validation(
                        "Specify format shadcn to select a build namespace or components.",
                    ));
                }
                args.words.push(source);
                args.format = format;
                args.registry = registry;
                args.select = components.map(selection).transpose()?.unwrap_or_default();
                Command::Validate
            }
            Self::Add {
                registry,
                components,
                portable,
                overwrite,
                diff,
                typecheck,
            } => {
                args.words.push(registry);
                args.words.extend(selection(components)?);
                args.portable = portable;
                args.overwrite = overwrite;
                args.diff = diff;
                check = typecheck;
                Command::Add
            }
            Self::Track {
                registry,
                components,
                from,
                portable,
                diff,
                bases,
            } => {
                args.words.push(registry);
                args.words.extend(selection(components)?);
                args.from = from;
                args.portable = portable;
                args.diff = diff;
                args.bases = bases;
                Command::Track
            }
            Self::Update(options) | Self::Candidate(options) => {
                if candidate_required && options.candidate.is_none() {
                    return Err(Error::validation("A candidate and registry are required."));
                }
                args.words = options
                    .components
                    .map(selection)
                    .transpose()?
                    .unwrap_or_default();
                args.exclude = unique(options.exclude);
                args.registry = options.registry;
                args.merge = options.merge;
                args.portable = options.portable;
                args.overwrite = options.overwrite;
                args.diff = options.diff;
                args.explain = options.explain;
                args.candidate = options.candidate;
                check = options.typecheck;
                Command::Update
            }
            Self::Remove {
                registry,
                components,
            } => {
                args.registry = registry;
                args.words = selection(components)?;
                Command::Remove
            }
        };
        args.preview = args.command.previewable();
        args.typecheck = check.is_some();
        if let Some(Typecheck::Project(file)) = check {
            args.tsconfig = Some(file);
        }
        let valid = args
            .words
            .iter()
            .chain(&args.select)
            .chain(&args.exclude)
            .chain(&args.registry)
            .chain(&args.from)
            .chain(&args.candidate)
            .chain(&args.tsconfig)
            .all(|text| name(text));
        if !valid {
            return Err(Error::validation(
                "Expected nonempty, trimmed project inputs.",
            ));
        }
        Ok(args)
    }
}

/// Access to engine-managed downloads and package installation. Supplied
/// extensions run in their own host and are outside this restriction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    Offline,
    Online,
}

/// Reusable, synchronous API. Every operation observes the current files.
/// Opening a project never runs extensions or writes project state.
/// Call from a synchronous thread or a blocking worker such as Tokio's
/// `spawn_blocking`. I/O uses an internal current-thread runtime.
/// Use [`crate::runtime::Cancellation::scope`] to cancel one operation.
pub struct Project {
    pub(crate) root: PathBuf,
    network: Network,
    extensions: Extensions,
}

impl Project {
    /// Resolve the root once. Offline mode restricts engine-managed
    /// network and package operations. It cannot sandbox a supplied host.
    pub fn open(root: impl AsRef<std::path::Path>, network: Network) -> Result<Self> {
        Ok(Self {
            root: crate::paths::project_root(root.as_ref())?,
            network,
            extensions: Extensions::default(),
        })
    }

    /// Supply an adapter for executable project configuration or plugins.
    /// The caller is responsible for trust in that code.
    #[must_use]
    pub fn with_extensions(mut self, extensions: Extensions) -> Self {
        self.extensions = extensions;
        self
    }

    /// Inspect or preview a command, returning its versioned JSON result.
    pub fn query(&self, query: Query) -> Result<Value> {
        crate::runtime::check()?;
        let args = query.arguments(self)?;
        match args.command {
            Command::Status | Command::Doctor => inspect::inspect(&args),
            Command::List => registry::list(&args),
            Command::Validate => registry::validate::validate(&args),
            Command::Track => plan::track::run(&args),
            Command::Remove => plan::remove::preview(&args),
            Command::Add | Command::Update => plan::workflow::run(&args),
            _ => Err(Error::validation("Expected a read-only query.")),
        }
    }

    /// Pass an [add](crate::Add), [update](crate::Update), [track](crate::Track)
    /// or [removal](crate::Remove) directly, or customize a [Plan]. For
    /// conflicts, pass the plan obtained from [crate::ProjectDraft::resume].
    /// Re-evaluate after a stale response or after changing inputs.
    pub fn plan(&self, plan: impl Into<Plan>) -> Result<ProjectPlan> {
        crate::runtime::check()?;
        project::read(self, plan.into())
    }

    /// Report initial file, document and package conflicts for add or update.
    ///
    /// ```compile_fail
    /// # use regpick_core::{Project, Remove};
    /// # fn inspect(project: &Project) {
    /// // Removal has no interactive choices. Use project.plan for this request.
    /// project.conflicts(Remove::new(["button"])).unwrap();
    /// # }
    /// ```
    pub fn conflicts(
        &self,
        operation: impl Into<ConflictRequest>,
    ) -> Result<crate::ConflictReview> {
        crate::runtime::check()?;
        project::conflicts(self, operation.into())
    }

    /// Rebuild the approved operation under an exclusive project lock.
    /// A pending journal requires separate recovery. A package failure
    /// can follow a successful file commit. Inspect the receipt before retrying.
    /// [Project-only consent](WriteConsent::ProjectOnly) refuses the whole
    /// operation if it requires a package command.
    pub fn apply(
        &self,
        reference: ProjectReference,
        consent: WriteConsent,
    ) -> Result<ProjectReceipt> {
        crate::runtime::check()?;
        project::write(self, reference, consent)
    }
}
