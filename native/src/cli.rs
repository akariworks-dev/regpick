pub mod help;
pub mod verdict;
use crate::error::{Error, Result};
use indexmap::IndexMap;
use std::path::PathBuf;

// Subcommands can further restrict these options before configuration runs.
const VALUES: &[&str] = &[
    "cwd",
    "tsconfig",
    "from",
    "expect-plan",
    "candidate",
    "format",
    "type",
    "registry",
    "select",
    "exclude",
    "max-rows",
];
pub const OPTIONS: &[(&str, &str)] = &[
    ("status", "json"),
    ("doctor", "json bases"),
    ("list", "json cache offline"),
    ("validate", "json cache offline format registry select"),
    ("conflicts", "json offline check registry exclude merge"),
    (
        "add",
        "yes all dry-run json diff typecheck tsconfig cache offline no-install save-base no-save-base portable overwrite select",
    ),
    (
        "update",
        "yes all dry-run json diff typecheck tsconfig cache offline no-install save-base portable overwrite merge expect-plan candidate check explain registry exclude",
    ),
    (
        "track",
        "yes dry-run json diff bases portable from offline cache",
    ),
    ("remove", "yes dry-run json registry"),
    ("cache", "json yes http-only"),
    ("review", "candidate offline check format max-rows"),
    ("init", "yes force"),
    ("config", "yes dry-run"),
    ("registry", "yes dry-run"),
    ("create", "type dry-run yes"),
    ("completion", ""),
    ("pack", "force format registry select"),
    ("demo", ""),
];

#[derive(Default, Debug)]
pub struct Args {
    pub command: String,
    pub bare: bool,
    // Set only by the built-in offline walkthrough, never by a CLI option.
    pub isolated: bool,
    pub words: Vec<String>,
    pub root: PathBuf,
    flags: IndexMap<String, Vec<String>>,
}

impl Args {
    /// Only a new plan under the writer lock can turn a guided preview
    /// into a write. Pin the verified Git object, never a moving reference.
    pub fn track_selection(&mut self, from: Option<&str>, storage: Option<&str>) {
        debug_assert_eq!(self.command, "track");
        self.flags.shift_remove("from");
        if let Some(revision) = from {
            self.flags.insert("from".into(), vec![revision.into()]);
        }
        if let Some(storage) = storage {
            self.flags.shift_remove("dry-run");
            if storage == "portable" {
                self.flags.insert("portable".into(), vec![]);
            }
        }
    }

    pub fn checkout(
        root: &std::path::Path,
        registry: &str,
        candidate: &std::path::Path,
        offline: bool,
    ) -> (Self, Self) {
        let readonly = |command: &str, options: &[&str]| Self {
            command: command.into(),
            root: root.into(),
            flags: options
                .iter()
                .map(|name| ((*name).to_owned(), Vec::new()))
                .collect(),
            ..Self::default()
        };
        let mut preview = readonly("update", &["json", "merge", "explain", "typecheck"]);
        if offline {
            preview.flags.insert("offline".into(), vec![]);
        }
        preview
            .flags
            .insert("registry".into(), vec![registry.into()]);
        preview.flags.insert(
            "candidate".into(),
            vec![candidate.to_string_lossy().into_owned()],
        );
        (preview, readonly("doctor", &["json", "bases"]))
    }

    pub fn has(&self, key: &str) -> bool {
        self.flags.contains_key(key)
    }

    pub fn value(&self, key: &str) -> Option<&str> {
        self.flags.get(key)?.first().map(String::as_str)
    }

    pub fn component_names(&self, name: &str) -> Result<Vec<String>> {
        let Some(values) = self.flags.get(name) else {
            return Ok(vec![]);
        };
        let names: indexmap::IndexSet<_> = values
            .iter()
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .collect();
        if names.contains("") {
            return Err(Error::validation(format!(
                "Expected component names for --{name}."
            )));
        }
        Ok(names.into_iter().map(String::from).collect())
    }

    pub fn parse(raw: &[String]) -> Result<Self> {
        let mut args = Self {
            bare: raw.len() == 1,
            ..Self::default()
        };
        let mut tokens = raw.iter();
        while let Some(token) = tokens.next() {
            if token == "--" {
                args.words.extend(tokens.cloned());
                break;
            }
            if let Some(long) = token.strip_prefix("--") {
                let (name, value) = long
                    .split_once('=')
                    .map_or((long, None), |(n, v)| (n, Some(v)));
                if VALUES.contains(&name) {
                    let entries = args.flags.entry(name.into()).or_default();
                    if !entries.is_empty() && name != "exclude" {
                        return Err(Error::validation(format!("Specify --{name} only once.")));
                    }
                    let value = match (value, tokens.as_slice().first()) {
                        (Some(value), _) => value,
                        (None, None) => {
                            return Err(Error::validation(format!(
                                "Option '--{name} <value>' argument missing"
                            )));
                        }
                        (None, Some(next)) if next.starts_with('-') && next.len() > 1 => {
                            return Err(Error::validation(format!(
                                "Option '--{name}' argument is ambiguous.\nDid you forget to specify the option argument for '--{name}'?\nTo specify an option argument starting with a dash use '--{name}=-XYZ'."
                            )));
                        }
                        (None, Some(_)) => tokens.next().expect("checked argument"),
                    };
                    entries.push(value.into());
                } else {
                    if name != "help"
                        && !OPTIONS
                            .iter()
                            .any(|(_, opts)| opts.split_ascii_whitespace().any(|o| o == name))
                    {
                        return Err(Error::validation(format!("Unknown option '--{name}'")));
                    }
                    if value.is_some() {
                        return Err(Error::validation(format!(
                            "Option '--{name}' does not take an argument"
                        )));
                    }
                    args.flags.entry(name.into()).or_default();
                }
            } else if let Some(short) = token.strip_prefix('-').filter(|s| !s.is_empty()) {
                for letter in short.chars() {
                    let key = match letter {
                        'y' => "yes",
                        'a' => "all",
                        'h' => "help",
                        'f' => "force",
                        _ => return Err(Error::validation(format!("Unknown option '-{letter}'"))),
                    };
                    args.flags.entry(key.into()).or_default();
                }
            } else {
                args.words.push(token.clone());
            }
        }
        let preview = args.words.first().is_some_and(|s| s == "preview");
        if args.words.is_empty()
            || args.words[0] == "help"
            || args.has("help")
            || (preview && args.words.len() == 1)
        {
            args.command = "help".into();
            return Ok(args);
        }
        if preview {
            args.words.remove(0);
            args.flags.entry("dry-run".into()).or_default();
        }
        args.command = args.words.remove(0);
        let command = args.command.as_str();
        if preview && !matches!(command, "add" | "track" | "update" | "remove") {
            return Err(Error::validation(
                "Use regpick preview with add, track, update or remove.",
            ));
        }
        let (_, allowed) = OPTIONS
            .iter()
            .find(|(name, _)| *name == command)
            .ok_or_else(|| help::unknown(command))?;
        if command == "demo" && raw.len() != 1 {
            return Err(Error::validation(
                "Run regpick demo without options or arguments.",
            ));
        }
        if command == "review" && args.has("json") {
            return Err(Error::validation(
                "Use regpick review <projects.json> --candidate <release.json> --format json for the full readiness report. Omit --max-rows.",
            ));
        }
        for (flag, values) in &args.flags {
            if flag != "cwd" && !allowed.split_whitespace().any(|key| key == flag) {
                return Err(Error::validation(format!(
                    "Unsupported option --{flag} for {command}. Run regpick help {command}."
                )));
            }
            if flag != "exclude" && values.iter().any(|v| v.trim().is_empty()) {
                return Err(Error::validation(format!("Expected a value for --{flag}.")));
            }
        }
        if args.has("cache") && args.has("offline") {
            return Err(Error::validation(
                "Choose --cache for online use or --offline for cached reads.",
            ));
        }
        if matches!(command, "pack" | "validate") {
            let built = args.value("format") == Some("shadcn");
            if args
                .value("registry")
                .is_some_and(|s| !built || !crate::selection::namespace(s))
            {
                return Err(Error::validation(
                    "Use --registry @namespace with a built directory and --format shadcn.",
                ));
            }
            if !args.component_names("select")?.is_empty() && !built {
                return Err(Error::validation(
                    "Use --select name[,name] with a built directory and --format shadcn.",
                ));
            }
        }
        if args.has("tsconfig") && !args.has("typecheck") {
            return Err(Error::validation(
                "Use --tsconfig with --typecheck to preview changes.",
            ));
        }
        if matches!(command, "status" | "doctor") && !args.words.is_empty() {
            return Err(Error::validation(format!(
                "Run {command} without arguments."
            )));
        }
        if command == "completion" {
            return Ok(args);
        }
        let directory = PathBuf::from(args.value("cwd").unwrap_or("."));
        if command == "create" && !directory.is_dir() {
            return Err(Error::validation(
                "Use --cwd to select an existing parent directory.",
            ));
        }
        args.root = directory.canonicalize()?;
        if !args.root.is_dir() {
            return Err(Error::validation("Expected a project directory."));
        }
        Ok(args)
    }
}

pub fn count(n: usize, label: &str) -> String {
    format!("{n} {label}{}", if n == 1 { "" } else { "s" })
}

/// Human fields must not inject terminal control codes or forge a second row.
pub fn field(s: &str) -> String {
    if !s
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return s.into();
    }
    let quoted = serde_json::Value::String(s.into()).to_string();
    let mut result = String::new();
    for c in quoted.chars() {
        if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
            result.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            result.push(c);
        }
    }
    result
}

pub fn remove(args: &Args) -> Result<serde_json::Value> {
    if args.has("json") && !args.has("dry-run") {
        return Err(Error::validation(
            "Use remove --dry-run with --json to preview changes.",
        ));
    }
    if args.words.is_empty() || args.words.iter().any(|s| s.trim().is_empty()) {
        return Err(Error::validation(
            "Expected remove <component> [components...].",
        ));
    }
    let filter = crate::selection::Filter {
        registry: args.value("registry"),
        names: &args.words,
        exclude: &[],
    };
    let lock = (!args.has("dry-run"))
        .then(|| crate::transaction::begin_command(args, false))
        .transpose()?;
    let plan = crate::plan::remove::RemovalPlan::prepare(&args.root, &filter)?;
    let Some(lock) = lock else {
        return Ok(plan.report());
    };
    render_remove(&plan.report());
    if !args.has("yes") && !crate::prompt::interactive() {
        return Err(Error::validation(
            "Review remove --dry-run, then use --yes to remove components in a non-interactive terminal.",
        ));
    }
    if !args.has("yes") {
        crate::prompt::approve(
            "Remove the selected components and delete only the files marked for deletion?",
            false,
            "Removal cancelled.",
        )?;
    }
    let count = plan.components.len();
    plan.commit(&lock)?;
    Ok(
        serde_json::json!({"message":format!("Removed {count} component{}.",if count==1{""}else{"s"})}),
    )
}

pub fn render_remove(report: &serde_json::Value) {
    for component in report["components"].as_array().expect("removal") {
        println!(
            "Remove {} ({})",
            field(component["name"].as_str().unwrap_or_default()),
            field(component["source"].as_str().unwrap_or("unknown registry"))
        );
        for file in component["files"].as_array().expect("files") {
            println!(
                "  {:14} {}",
                file["action"].as_str().unwrap_or_default(),
                field(file["path"].as_str().unwrap_or_default())
            );
        }
    }
    crate::documents::render_report(report);
    println!("Packages and unselected components will stay installed.");
}

pub fn cache(args: &Args) -> Result<serde_json::Value> {
    let store = crate::cache::Cache::new(&args.root)?;
    match args.words.as_slice() {
        [op] if op == "list" && !args.has("yes") && !args.has("http-only") => Ok(
            serde_json::json!({"schemaVersion":1,"command":"cache","operation":"list","status":"ok","entries":store.list()?}),
        ),
        [op] if op == "clean" && !args.has("json") => {
            let entries: Vec<_> = store
                .list()?
                .into_iter()
                .filter(|e| !args.has("http-only") || e.name.starts_with("http-"))
                .collect();
            if !args.has("yes") && !entries.is_empty() {
                if !crate::prompt::interactive() {
                    let flag = if args.has("http-only") {
                        " --http-only"
                    } else {
                        ""
                    };
                    return Err(Error::validation(format!(
                        "Review cache list, then run cache clean{flag} --yes in a non-interactive terminal."
                    )));
                }
                let bases = entries
                    .iter()
                    .filter(|e| e.name.starts_with("base-"))
                    .count();
                if bases > 0 {
                    println!(
                        "This removes {bases} private merge originals. Use cache clean --http-only to keep them."
                    );
                }
                crate::prompt::approve(
                    &format!("Delete {} cached entries for this project?", entries.len()),
                    false,
                    "Cache cleanup cancelled.",
                )?;
            }
            let count = store.clean(&entries)?;
            Ok(serde_json::json!({"message": format!("Removed cached entries: {count}")}))
        }
        [op] if op == "list" || op == "clean" => Err(Error::validation(
            "Use cache list [--json] or cache clean [--http-only] [--yes].",
        )),
        _ => Err(Error::validation("Expected cache list or cache clean.")),
    }
}

pub fn render_cache(value: &serde_json::Value) {
    let entries = value["entries"].as_array().expect("cache entries");
    for e in entries {
        println!(
            "{}  {}  {}",
            e["name"].as_str().unwrap_or_default(),
            count(e["bytes"].as_u64().unwrap_or_default() as usize, "byte"),
            e["modifiedAt"].as_str().unwrap_or_default()
        );
    }
    println!("Cached entries for this project: {}", entries.len());
    for (prefix, label) in [("base-", "Private originals"), ("http-", "HTTP responses")] {
        let (size, bytes) = entries
            .iter()
            .filter(|v| v["name"].as_str().is_some_and(|s| s.starts_with(prefix)))
            .fold((0usize, 0u64), |(n, bytes), v| {
                (
                    n + 1,
                    bytes.saturating_add(v["bytes"].as_u64().unwrap_or_default()),
                )
            });
        println!(
            "{label}: {size} ({bytes} byte{})",
            if bytes == 1 { "" } else { "s" }
        );
    }
}
