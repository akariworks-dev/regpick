//! Validate all CLI combinations before evaluating configuration, reading a
//! registry or acquiring a project lock. Only Apply can enter a transaction.
use crate::cli::Args;
use crate::error::{Error, Result};
use crate::hash;
use crate::selection::{SHADCN, qualified};
use indexmap::IndexSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Add,
    Update,
    Track,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Update => "update",
            Self::Track => "track",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Preview,
    Apply,
    Conflicts,
}

pub struct Request<'a> {
    pub args: &'a Args,
    pub kind: Kind,
    pub mode: Mode,
    pub source: Option<&'a str>,
    pub names: Vec<String>,
    pub exclude: Vec<String>,
    excluded: std::collections::HashSet<String>,
    pub interactive: bool,
    pub save_base: bool,
    pub expected: Option<regpick_policy::Digest>,
}

impl Request<'_> {
    pub fn parse(args: &Args) -> Result<Request<'_>> {
        let interactive = !args.isolated && crate::prompt::interactive() && !args.has("json");
        let preview = ["dry-run", "diff", "typecheck", "check", "explain", "bases"]
            .iter()
            .any(|key| args.has(key));
        let conflicts = args.command == "conflicts";
        let mode = if conflicts {
            Mode::Conflicts
        } else if preview {
            Mode::Preview
        } else {
            Mode::Apply
        };
        let (command, words) = if conflicts {
            let Some((kind, words)) = args.words.split_first() else {
                return Err(Error::validation(
                    "Expected conflicts update or conflicts add.",
                ));
            };
            (kind.as_str(), words)
        } else {
            (args.command.as_str(), args.words.as_slice())
        };
        let kind = match command {
            "add" => Kind::Add,
            "update" => Kind::Update,
            "track" if !conflicts => Kind::Track,
            _ => {
                return Err(Error::validation(
                    "Expected conflicts update or conflicts add.",
                ));
            }
        };
        if args.has("json") && mode == Mode::Apply {
            return Err(Error::validation(format!(
                "Use {command} --dry-run with --json to preview changes."
            )));
        }
        let mut source = None;
        let mut exclude = vec![];
        let names = if kind == Kind::Update {
            exclude = args.component_names("exclude")?;
            words
        } else {
            let registry = words
                .first()
                .map(String::as_str)
                .filter(|s| !s.trim().is_empty());
            if conflicts
                && (registry.is_none()
                    || words.len() < 2
                    || ["registry", "exclude", "merge"].iter().any(|k| args.has(k)))
            {
                return Err(Error::validation(
                    "Use conflicts add <registry> <components...> without --registry, --exclude or --merge.",
                ));
            }
            if kind == Kind::Track
                && (registry.is_none()
                    || (words.len() == 1 && registry.and_then(qualified).is_none())
                    || words.iter().any(|s| s.trim().is_empty()))
            {
                return Err(Error::validation(
                    "Expected track @namespace/item or track <registry> <components...>.",
                ));
            }
            source = Some(
                registry.ok_or_else(|| Error::validation("Missing registry source for 'add'."))?,
            );
            &words[1..]
        };
        if names.iter().any(|s| s.trim().is_empty()) {
            return Err(Error::validation("Expected a non-empty component name."));
        }
        let mut names: IndexSet<String> = names.iter().cloned().collect();
        names.extend(args.component_names("select")?);
        if args.has("all") && (!names.is_empty() || source.and_then(qualified).is_some()) {
            return Err(Error::validation(
                "Choose either --all or specific components.",
            ));
        }
        if kind == Kind::Add
            && !interactive
            && !args.has("all")
            && names.is_empty()
            && source.and_then(qualified).is_none()
        {
            return Err(Error::validation(
                "Specify component names or use --all for a non-interactive add.",
            ));
        }
        if args.has("merge") && args.has("overwrite") {
            return Err(Error::validation("Choose either --merge or --overwrite."));
        }
        let excluded: std::collections::HashSet<_> = exclude.iter().cloned().collect();
        let overlap = names
            .iter()
            .filter(|n| excluded.contains(*n))
            .map(String::as_str)
            .collect::<Vec<_>>();
        if !overlap.is_empty() {
            return Err(Error::validation(format!(
                "Cannot both update and exclude: {}.",
                overlap.join(", ")
            )));
        }
        const PREVIEWS: &str = "--dry-run, --diff, --check, --explain, --typecheck";
        if args.has("candidate") && (!preview || !args.has("registry")) {
            return Err(Error::validation(format!(
                "Use --candidate with --registry and a read-only preview flag ({PREVIEWS})."
            )));
        }
        let expected =
            args.value("expect-plan")
                .map(|value| {
                    hash::parse(value).ok_or_else(|| Error::validation(
                    "Expected a 64-character lowercase SHA-256 identifier for --expect-plan.",
                ))
                })
                .transpose()?;
        if expected.is_some() {
            if preview {
                return Err(Error::validation(format!(
                    "Use --expect-plan when applying a reviewed update, without preview flags ({PREVIEWS})."
                )));
            }
            if !interactive && !args.has("yes") {
                return Err(Error::validation(
                    "Use --yes to approve a reviewed update in a non-interactive terminal. --expect-plan only checks the plan.",
                ));
            }
        }
        if !interactive && !args.has("yes") && mode == Mode::Apply {
            match kind {
                Kind::Add => {
                    return Err(Error::validation(
                        "Review add --dry-run, then use --yes for a non-interactive install. Use --overwrite to replace conflicting files.",
                    ));
                }
                Kind::Track => {
                    return Err(Error::validation(
                        "Review track --dry-run, then use --yes to record the verified files.",
                    ));
                }
                Kind::Update => {}
            }
        }
        let save_base = args.has("save-base") || args.has("merge") || args.has("portable");
        if args.has("no-save-base") && save_base {
            return Err(Error::validation(
                "Choose --no-save-base, --save-base or --portable.",
            ));
        }
        Ok(Request {
            kind,
            mode,
            args,
            source,
            names: names.into_iter().collect(),
            exclude,
            excluded,
            expected,
            save_base,
            interactive,
        })
    }

    pub fn report_positions(&self) -> bool {
        self.kind == Kind::Update
            && self.merge()
            && !self.args.has("json")
            && (self.args.has("diff")
                || self.mode == Mode::Apply
                    && self.interactive
                    && !self.args.has("yes")
                    && !self.args.has("all")
                    && self.expected.is_none())
    }

    pub fn guided_update(&self) -> bool {
        self.kind == Kind::Update && self.args.bare && crate::prompt::guided()
    }

    pub fn merge(&self) -> bool {
        self.args.has("merge") || self.guided_update()
    }

    pub fn auto_base(&self) -> bool {
        self.kind == Kind::Add
            && self.mode == Mode::Apply
            && !self.save_base
            && !self.args.has("no-save-base")
            && !self.args.has("yes")
            && crate::prompt::guided()
    }

    pub fn registry(&self) -> Option<&str> {
        self.args.value("registry")
    }

    pub fn filtered(&self) -> bool {
        self.registry().is_some() || !self.names.is_empty() || !self.exclude.is_empty()
    }

    pub fn excludes(&self, source: &str, name: &str) -> bool {
        self.excluded.contains(name)
            || (source == SHADCN
                && qualified(name).is_some_and(|(scope, short)| {
                    self.registry().is_none_or(|r| scope == r) && self.excluded.contains(short)
                }))
    }
}
