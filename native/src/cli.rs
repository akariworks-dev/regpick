use crate::output;
mod command;
pub mod help;
pub use crate::invocation::{Command, Invocation};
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
#[derive(Default)]
struct Parsed {
    command: Command,
    words: Vec<String>,
    flags: IndexMap<String, Vec<String>>,
    root: PathBuf,
    bare: bool,
}

impl Parsed {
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
                        && !Command::topics().any(|cmd| command::options(cmd).contains(&name))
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
            args.command = Command::Help;
            return Ok(args);
        }
        if preview {
            args.words.remove(0);
            args.flags.entry("dry-run".into()).or_default();
        }
        let name = args.words.remove(0);
        let parsed = name.parse::<Command>();
        if preview && !parsed.is_ok_and(Command::previewable) {
            return Err(Error::validation(
                "Use regpick preview with add, track, update or remove.",
            ));
        }
        let command = parsed.map_err(|_| help::unknown(&name))?;
        args.command = command;
        let allowed = command::options(command);
        if command == Command::Demo && raw.len() != 1 {
            return Err(Error::validation(
                "Run regpick demo without options or arguments.",
            ));
        }
        if command == Command::Review && args.has("json") {
            return Err(Error::validation(
                "Use regpick review <projects.json> --candidate <release.json> --format json for the full readiness report. Omit --max-rows.",
            ));
        }
        for (flag, values) in &args.flags {
            if flag != "cwd" && !allowed.contains(&flag.as_str()) {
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
        if matches!(command, Command::Pack | Command::Validate) {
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
        if matches!(command, Command::Status | Command::Doctor) && !args.words.is_empty() {
            return Err(Error::validation(format!(
                "Run {command} without arguments."
            )));
        }
        if command == Command::Completion {
            return Ok(args);
        }
        let directory = PathBuf::from(args.value("cwd").unwrap_or("."));
        if command == Command::Create && !directory.is_dir() {
            return Err(Error::validation(
                "Use --cwd to select an existing parent directory.",
            ));
        }
        args.root = crate::paths::canonical(&directory)?;
        if !args.root.is_dir() {
            return Err(Error::validation("Expected a project directory."));
        }
        Ok(args)
    }
}

pub fn parse(raw: &[String]) -> Result<Invocation> {
    let args = Parsed::parse(raw)?;
    let names = |key| {
        if args.command == Command::Help {
            Ok(Vec::new())
        } else {
            args.component_names(key)
        }
    };
    Ok(Invocation {
        select: names("select")?,
        exclude: names("exclude")?,
        interactive: crate::prompt::interactive(),
        guided: crate::prompt::guided(),
        approved: args.has("yes"),
        preview: args.has("dry-run"),
        machine: args.has("json"),
        cache: args.has("cache"),
        offline: args.has("offline"),
        all: args.has("all"),
        overwrite: args.has("overwrite"),
        check: args.has("check"),
        diff: args.has("diff"),
        explain: args.has("explain"),
        typecheck: args.has("typecheck"),
        portable: args.has("portable"),
        merge: args.has("merge"),
        bases: args.has("bases"),
        no_install: args.has("no-install"),
        save_base: args.has("save-base"),
        no_save_base: args.has("no-save-base"),
        force: args.has("force"),
        http_only: args.has("http-only"),
        candidate: args.value("candidate").map(str::to_owned),
        template: args.value("type").map(str::to_owned),
        registry: args.value("registry").map(str::to_owned),
        format: args.value("format").map(str::to_owned),
        from: args.value("from").map(str::to_owned),
        expect_plan: args.value("expect-plan").map(str::to_owned),
        tsconfig: args.value("tsconfig").map(str::to_owned),
        max_rows: args.value("max-rows").map(str::to_owned),
        command: args.command,
        root: args.root,
        words: args.words,
        bare: args.bare,
        ..Invocation::default()
    })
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

pub fn remove(args: &Invocation) -> Result<serde_json::Value> {
    if args.machine && !args.preview {
        return Err(Error::validation(
            "Use remove --dry-run with --json to preview changes.",
        ));
    }
    if args.words.is_empty() || args.words.iter().any(|s| s.trim().is_empty()) {
        return Err(Error::validation(
            "Expected remove <component> [components...].",
        ));
    }
    crate::transaction::Pending::Recover
        .preview_or_write(args, args.preview, |lock| remove_selected(args, lock))
}

fn remove_selected(
    args: &Invocation,
    lock: Option<&crate::lock::ProjectLock>,
) -> Result<serde_json::Value> {
    let filter = crate::selection::Filter {
        registry: args.registry.as_deref(),
        names: &args.words,
        exclude: &[],
    };
    let plan = crate::plan::remove::RemovalPlan::prepare(&args.root, &filter)?;
    let Some(lock) = lock else {
        return Ok(plan.report());
    };
    render_remove(&plan.report());
    if !args.approved && !crate::prompt::interactive() {
        return Err(Error::validation(
            "Review remove --dry-run, then use --yes to remove components in a non-interactive terminal.",
        ));
    }
    if !args.approved {
        crate::prompt::approve(
            "Remove the selected components and delete only the files marked for deletion?",
            false,
            "Removal cancelled.",
        )?;
    }
    let count = plan.components.len();
    plan.commit(lock)?;
    Ok(
        serde_json::json!({"message":format!("Removed {count} component{}.",if count==1{""}else{"s"})}),
    )
}

pub fn render_remove(report: &serde_json::Value) {
    for component in report["components"].as_array().expect("removal") {
        output::line!(
            "Remove {} ({})",
            field(component["name"].as_str().unwrap_or_default()),
            field(component["source"].as_str().unwrap_or("unknown registry"))
        );
        for file in component["files"].as_array().expect("files") {
            output::line!(
                "  {:14} {}",
                file["action"].as_str().unwrap_or_default(),
                field(file["path"].as_str().unwrap_or_default())
            );
        }
    }
    crate::documents::render_report(report);
    output::line!("Packages and unselected components will stay installed.");
}

pub fn cache(args: &Invocation) -> Result<serde_json::Value> {
    let store = crate::cache::Cache::new(&args.root)?;
    match args.words.as_slice() {
        [op] if op == "list" && !args.approved && !args.http_only => Ok(
            serde_json::json!({"schemaVersion":1,"command":"cache","operation":"list","status":"ok","entries":store.list()?}),
        ),
        [op] if op == "clean" && !args.machine => {
            let entries: Vec<_> = store
                .list()?
                .into_iter()
                .filter(|e| !args.http_only || e.name.starts_with("http-"))
                .collect();
            if !args.approved && !entries.is_empty() {
                if !crate::prompt::interactive() {
                    let flag = if args.http_only { " --http-only" } else { "" };
                    return Err(Error::validation(format!(
                        "Review cache list, then run cache clean{flag} --yes in a non-interactive terminal."
                    )));
                }
                let bases = entries
                    .iter()
                    .filter(|e| e.name.starts_with("base-"))
                    .count();
                if bases > 0 {
                    output::line!(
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
        output::line!(
            "{}  {}  {}",
            e["name"].as_str().unwrap_or_default(),
            count(e["bytes"].as_u64().unwrap_or_default() as usize, "byte"),
            e["modifiedAt"].as_str().unwrap_or_default()
        );
    }
    output::line!("Cached entries for this project: {}", entries.len());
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
        output::line!(
            "{label}: {size} ({bytes} byte{})",
            if bytes == 1 { "" } else { "s" }
        );
    }
}
