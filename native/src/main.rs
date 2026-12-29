#![forbid(unsafe_code)]
mod atomic;
mod bases;
mod cache;
mod cli;
mod config;
mod create;
mod demo;
mod documents;
mod error;
mod extensions;
mod graph;
mod hash;
mod history;
mod host;
mod http;
mod imports;
mod inputs;
mod inspect;
mod interaction;
mod invocation;
mod json;
mod layout;
mod lock;
mod merge;
mod output;
mod pack;
mod packages;
mod paths;
mod plan;
mod plugins;
mod prefix;
mod prompt;
mod registry;
mod review;
mod runtime;
mod sdk;
mod selection;
mod start;
mod state;
mod terminal;
mod transaction;

use cli::{Command, field, verdict::Verdict};
use error::Result;
use serde_json::{Value, json};
use std::process::ExitCode;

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
    serde_json::from_str(include_str!("../../package.json")).expect("project package metadata")
}

fn version() -> &'static str {
    package().version
}

enum Output {
    Command(Value),
    Text(String),
}

struct Outcome {
    output: Output,
    verdict: Verdict,
}

impl Outcome {
    fn text(text: String) -> Self {
        Self {
            output: Output::Text(text),
            verdict: Verdict::Success,
        }
    }
}

fn run(raw: &[String]) -> Result<Outcome> {
    let mut options = raw.iter().map(String::as_str).filter(|s| *s != "--json");
    if matches!(
        (options.next(), options.next()),
        (Some("--version" | "-v"), None)
    ) {
        return Ok(Outcome {
            output: Output::Command(
                json!({"schemaVersion":1,"status":"version","version":version()}),
            ),
            verdict: Verdict::Success,
        });
    }
    let Some(args) = start::command(raw)? else {
        return Ok(Outcome::text(String::new()));
    };
    if !args.machine
        && !matches!(
            args.command,
            Command::Help | Command::Demo | Command::Review | Command::Completion
        )
    {
        output::line!("regpick");
    }
    let value = match args.command {
        Command::Help => {
            json!({"schemaVersion":1,"status":"help","usage":cli::help::usage(&args)?})
        }
        Command::Completion => return cli::help::completion(&args).map(Outcome::text),
        Command::Validate => registry::validate::validate(&args)?,
        Command::List => registry::list(&args)?,
        Command::Pack => pack::pack(&args)?,
        Command::Cache => cache::run(&args)?,
        Command::Init => config::init(&args)?,
        Command::Create => return terminal::create::run(&args).map(Outcome::text),
        Command::Demo => return demo::run().map(Outcome::text),
        Command::Config | Command::Registry => {
            return config::settings::run(&args)
                .map(terminal::settings::render)
                .map(Outcome::text);
        }
        Command::Add | Command::Update | Command::Conflicts => plan::workflow::run(&args)?,
        Command::Track => plan::track::run(&args)?,
        Command::Remove => plan::remove::run(&args)?,
        Command::Status | Command::Doctor => inspect::inspect(&args)?,
        Command::Review => {
            let (text, ok) = review::run(&args)?;
            return Ok(Outcome {
                output: Output::Text(text),
                verdict: if args.check && !ok {
                    Verdict::NeedsReview
                } else {
                    Verdict::Success
                },
            });
        }
    };
    Ok(Outcome {
        verdict: Verdict::command(&args, &value),
        output: Output::Command(value),
    })
}

fn render(value: &Value) {
    if let Some(message) = value["message"].as_str() {
        output::line!("{}", field(message));
        terminal::validate::render_build(&value["build"], true);
        return;
    }
    match value["command"].as_str() {
        Some("conflicts") => terminal::plan::conflicts(value),
        Some("validate") => terminal::validate::render(value),
        Some("list") => terminal::list::render(value),
        Some(command @ ("track" | "remove")) => {
            output::line!("Preview only. No project files will be changed.");
            if command == "track" {
                terminal::track::render(value);
            } else {
                cli::render_remove(value);
            }
        }
        Some("cache") => cli::render_cache(value),
        Some("doctor" | "status") => terminal::inspect::render(value),
        _ if value["status"] == "help" => {
            output::line!("{}", value["usage"].as_str().expect("usage text"))
        }
        _ if value["status"] == "version" => output::line!("{}", version()),
        _ => {}
    }
}

fn main() -> ExitCode {
    dispatch(std::env::args_os().skip(1).collect())
}

fn dispatch(raw: Vec<std::ffi::OsString>) -> ExitCode {
    if let [argument] = raw.as_slice() {
        match argument.to_str() {
            Some(sdk::READER) => return sdk::read(),
            Some(sdk::WRITER) => return sdk::write(),
            _ => {}
        }
    }
    let json = raw.iter().take_while(|a| *a != "--").any(|a| a == "--json");
    let result = raw
        .into_iter()
        .map(|arg| {
            arg.into_string()
                .map_err(|_| error::Error::validation("Expected UTF-8 command arguments."))
        })
        .collect::<Result<Vec<_>>>()
        .and_then(|args| {
            runtime::install()?;
            run(&args)
        });
    let status = match runtime::check().and(result) {
        Ok(Outcome { output, verdict }) => {
            match output {
                Output::Command(value) if json => output::json(&value),
                Output::Command(value) => render(&value),
                Output::Text(text) => output::text(format_args!("{text}")),
            }
            verdict.finish(json)
        }
        Err(error) => {
            if json {
                output::json(&error.report());
            } else if error.code == "UserCancelled" {
                output::error!("{}", prompt::text(&error.message));
            } else {
                output::error!("{}", prompt::text(&error.to_string()));
            }
            error.exit
        }
    };
    output::finish(status)
}

// Return the result before rendering or assigning an exit status. The
// upstream command tests use pipes for input and a private reply file so
// reports cannot be confused with messages written by plugins or tools.
#[test]
#[ignore = "subprocess driver for native/tests/upstream.mjs"]
fn command_result() {
    let Some(reply) = std::env::var_os("REGPICK_TEST_REPLY") else {
        return;
    };
    let args: Vec<String> = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let result = match run(&args).map(|result| result.output) {
        Ok(Output::Command(value)) => json!({ "result": value }),
        Ok(Output::Text(_)) => json!({}),
        Err(error) => json!({ "error": error }),
    };
    serde_json::to_writer(std::fs::File::create_new(reply).unwrap(), &result).unwrap();
}
