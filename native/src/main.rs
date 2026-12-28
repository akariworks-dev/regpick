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
mod pack;
mod packages;
mod paths;
mod plan;
mod plugins;
mod prefix;
mod prompt;
mod registry;
mod review;
mod selection;
mod start;
mod state;
mod transaction;

use cli::{Args, field};
use error::{Error, Result};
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
    exit: ExitCode,
}

impl Outcome {
    fn text(text: String) -> Self {
        Self {
            output: Output::Text(text),
            exit: ExitCode::SUCCESS,
        }
    }
}

fn result_code(args: &Args, value: &Value) -> ExitCode {
    match args.command.as_str() {
        "add" | "update"
            if matches!(
                value["typecheck"]["status"].as_str(),
                Some("failed" | "incomplete")
            ) =>
        {
            ExitCode::FAILURE
        }
        "track" if value["status"] == "unverified" => ExitCode::FAILURE,
        "doctor" | "validate" if value["status"] == "issues_found" => ExitCode::FAILURE,
        "conflicts" if args.has("check") && value["total"] != 0 => ExitCode::from(2),
        "update"
            if args.has("check") && value["status"] == "updates_available"
                || args.has("candidate") && value["reason"] == "no_components" =>
        {
            ExitCode::FAILURE
        }
        _ => ExitCode::SUCCESS,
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
            exit: ExitCode::SUCCESS,
        });
    }
    let Some(args) = start::command(raw)? else {
        return Ok(Outcome::text(String::new()));
    };
    let value = match args.command.as_str() {
        "help" => json!({"schemaVersion":1,"status":"help","usage":cli::help::usage(&args)?}),
        "completion" => return cli::help::completion(&args).map(Outcome::text),
        "validate" => registry::validate::validate(&args)?,
        "list" => registry::list(&args)?,
        "pack" => pack::pack(&args)?,
        "cache" => cli::cache(&args)?,
        "init" => config::init(&args)?,
        "create" => return create::run(&args).map(Outcome::text),
        "demo" => return demo::run().map(Outcome::text),
        "config" | "registry" => return config::settings::run(&args).map(Outcome::text),
        "add" | "update" | "conflicts" => plan::workflow::run(&args)?,
        "track" => plan::track::run(&args)?,
        "remove" => cli::remove(&args)?,
        "status" | "doctor" => inspect::inspect(&args)?,
        "review" => {
            let (text, ok) = review::run(&args)?;
            return Ok(Outcome {
                output: Output::Text(text),
                exit: if args.has("check") && !ok {
                    ExitCode::from(2)
                } else {
                    ExitCode::SUCCESS
                },
            });
        }
        command => {
            return Err(Error::validation(format!(
                "Command unavailable in this native build: {command}."
            )));
        }
    };
    Ok(Outcome {
        exit: result_code(&args, &value),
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
        Some("track") => plan::track::render(value),
        Some("remove") => cli::render_remove(value),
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
    match run(&raw) {
        Ok(Outcome { output, exit }) => {
            match output {
                Output::Command(value) if json => println!("{value}"),
                Output::Command(value) => render(&value),
                Output::Text(text) => print!("{text}"),
            }
            exit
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
