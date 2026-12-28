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
mod graph;
mod hash;
mod history;
mod host;
mod http;
mod imports;
mod inputs;
mod inspect;
mod json;
mod layout;
mod lock;
mod merge;
mod myers;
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
mod selection;
mod start;
mod state;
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
    let value = match args.command {
        Command::Help => {
            json!({"schemaVersion":1,"status":"help","usage":cli::help::usage(&args)?})
        }
        Command::Completion => return cli::help::completion(&args).map(Outcome::text),
        Command::Validate => registry::validate::validate(&args)?,
        Command::List => registry::list(&args)?,
        Command::Pack => pack::pack(&args)?,
        Command::Cache => cli::cache(&args)?,
        Command::Init => config::init(&args)?,
        Command::Create => return create::run(&args).map(Outcome::text),
        Command::Demo => return demo::run().map(Outcome::text),
        Command::Config | Command::Registry => {
            return config::settings::run(&args).map(Outcome::text);
        }
        Command::Add | Command::Update | Command::Conflicts => plan::workflow::run(&args)?,
        Command::Track => plan::track::run(&args)?,
        Command::Remove => cli::remove(&args)?,
        Command::Status | Command::Doctor => inspect::inspect(&args)?,
        Command::Review => {
            let (text, ok) = review::run(&args)?;
            return Ok(Outcome {
                output: Output::Text(text),
                verdict: if args.has("check") && !ok {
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
        println!("{}", field(message));
        registry::validate::render_build(&value["build"], true);
        return;
    }
    match value["command"].as_str() {
        Some("conflicts") => plan::render::conflicts(value),
        Some("validate") => registry::validate::render(value),
        Some("list") => registry::render(value),
        Some(command @ ("track" | "remove")) => {
            println!("Preview only. No project files will be changed.");
            if command == "track" {
                plan::track::render(value);
            } else {
                cli::render_remove(value);
            }
        }
        Some("cache") => cli::render_cache(value),
        Some("doctor" | "status") => inspect::render(value),
        _ if value["status"] == "help" => {
            println!("{}", value["usage"].as_str().expect("usage text"))
        }
        _ if value["status"] == "version" => println!("{}", version()),
        _ => {}
    }
}

fn main() -> ExitCode {
    let raw: Vec<_> = std::env::args().skip(1).collect();
    let json = raw.iter().take_while(|a| *a != "--").any(|a| a == "--json");
    let result = runtime::install().and_then(|_| run(&raw));
    match runtime::check().and(result) {
        Ok(Outcome { output, verdict }) => {
            match output {
                Output::Command(value) if json => println!("{value}"),
                Output::Command(value) => render(&value),
                Output::Text(text) => print!("{text}"),
            }
            verdict.finish(json)
        }
        Err(error) => {
            if json {
                println!("{}", error.report());
            } else if error.code == "UserCancelled" {
                eprintln!("{}", prompt::text(&error.message));
            } else {
                eprintln!("[{}] {}", error.code, prompt::text(&error.message));
            }
            ExitCode::FAILURE
        }
    }
}
