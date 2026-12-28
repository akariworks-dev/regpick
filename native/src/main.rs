#![forbid(unsafe_code)]
mod atomic;
mod bases;
mod cache;
mod cli;
mod config;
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
mod prefix;
mod prompt;
mod registry;
mod selection;
mod start;
mod state;
mod transaction;

use cli::{Args, field};
use error::{Error, Result};
use serde_json::{Value, json};
use std::process::ExitCode;

const USAGE: &str = "Usage: regpick <command> [options]\n\n  status    Compare local files with recorded hashes\n\nUse --cwd=<path> to select a project and --json for machine-readable output.";

// The CLI and SDK follow the same release. A PR is tested on its merge
// with main, which can include a newer npm release than the branch tip.
fn version() -> &'static str {
    #[derive(serde::Deserialize)]
    struct Package<'a> {
        version: &'a str,
    }
    serde_json::from_str::<Package<'static>>(include_str!("../../package.json"))
        .expect("project package metadata")
        .version
}

fn run(raw: &[String]) -> Result<Value> {
    let options: Vec<_> = raw
        .iter()
        .map(String::as_str)
        .filter(|s| *s != "--json")
        .collect();
    if matches!(options.as_slice(), ["--version" | "-v"]) {
        return Ok(json!({"schemaVersion":1,"status":"version","version":version()}));
    }
    let selected = start::menu(raw)?;
    let args = Args::parse(&selected)?;
    match args.command.as_str() {
        "help" => Ok(json!({"schemaVersion":1,"status":"help","usage":USAGE})),
        "validate" => registry::validate::validate(&args),
        "list" => registry::list(&args),
        "pack" => pack::pack(&args),
        "cache" => cli::cache(&args),
        "init" => config::init(&args),
        "add" | "update" | "conflicts" => plan::workflow::run(&args),
        "track" => plan::track::run(&args),
        "remove" => cli::remove(&args),
        "status" | "doctor" => inspect::inspect(&args),
        command => Err(Error::validation(format!(
            "Command unavailable in this native build: {command}."
        ))),
    }
}

fn main() -> ExitCode {
    let raw: Vec<_> = std::env::args().skip(1).collect();
    let json = raw.iter().take_while(|a| *a != "--").any(|a| a == "--json");
    match run(&raw) {
        Ok(value) => {
            if json {
                println!("{value}");
            } else {
                match value["status"].as_str() {
                    Some("help") => println!("{USAGE}"),
                    Some("version") => println!("{}", version()),
                    _ if value["message"].is_string() => {
                        println!("{}", field(value["message"].as_str().unwrap_or_default()));
                        registry::validate::render_build(&value["build"], true);
                    }
                    _ if matches!(
                        value["command"].as_str(),
                        Some("add" | "update" | "conflicts")
                    ) =>
                    {
                        plan::preview::render(&value)
                    }
                    _ if value["command"] == "validate" => registry::validate::render(&value),
                    _ if value["command"] == "list" => registry::render(&value),
                    _ if value["command"] == "track" => plan::track::render(&value),
                    _ if value["command"] == "remove" => cli::render_remove(&value),
                    _ if value["command"] == "cache" => cli::render_cache(&value),
                    _ => inspect::render(&value),
                }
            }
            let flag = |name: &str| {
                raw.iter()
                    .take_while(|s| *s != "--")
                    .any(|s| s == name || s.strip_prefix(name).is_some_and(|p| p.starts_with('=')))
            };
            match value["command"].as_str() {
                Some("add" | "update")
                    if matches!(
                        value["typecheck"]["status"].as_str(),
                        Some("failed" | "incomplete")
                    ) =>
                {
                    ExitCode::FAILURE
                }
                Some("track") if value["status"] == "unverified" => ExitCode::FAILURE,
                Some("doctor" | "validate") if value["status"] == "issues_found" => {
                    ExitCode::FAILURE
                }
                Some("conflicts") if flag("--check") && value["total"] != 0 => ExitCode::from(2),
                Some("update")
                    if flag("--check") && value["status"] == "updates_available"
                        || flag("--candidate") && value["reason"] == "no_components" =>
                {
                    ExitCode::FAILURE
                }
                _ => ExitCode::SUCCESS,
            }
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
