#![forbid(unsafe_code)]
mod cli;
mod demo;
mod host;
mod output;
mod prompt;
mod sdk;
mod start;
mod terminal;
#[cfg(test)]
mod atomic {
    pub mod failures;
}

use regpick_core::{commands, error, runtime, version};

use cli::{Command, field, verdict::Verdict};
use error::Result;
use serde_json::{Value, json};
use std::process::ExitCode;

enum Output {
    Command(Value),
    ReviewJson(regpick_core::review::ReadinessEvaluation),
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
        Command::Create => return terminal::create::run(&args).map(Outcome::text),
        Command::Demo => return demo::run().map(Outcome::text),
        Command::Config | Command::Registry => {
            return commands::settings(&args)
                .map(terminal::settings::render)
                .map(Outcome::text);
        }
        Command::Review => {
            let report = commands::review(&args)?;
            let verdict = if args.check && !report.ok {
                Verdict::NeedsReview
            } else {
                Verdict::Success
            };
            let output = if args.format.as_deref() == Some("json") {
                Output::ReviewJson(report)
            } else {
                Output::Text(report.markdown(args.max_rows)?)
            };
            return Ok(Outcome { output, verdict });
        }
        _ => commands::run(&args)?,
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

fn install_signals() -> Result<()> {
    let signal = runtime::Cancellation::current();
    ctrlc::set_handler(move || signal.cancel())
        .map_err(|_| error::Error::file("Could not install the cancellation handler."))
}

fn failure_exit(error: &error::Error) -> ExitCode {
    error
        .child_status
        .map_or(ExitCode::FAILURE, |code| ExitCode::from(code.get()))
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1).peekable();
    if args.next_if(|arg| arg == "--regpick-npm-v1").is_some() {
        let root = args.next().unwrap_or_default();
        let node = args.next().unwrap_or_default();
        if let Err(error) = host::install(root.as_ref(), node.as_ref()) {
            if args.take_while(|a| a != "--").any(|a| a == "--json") {
                output::json(&error.report());
            } else {
                output::error!("{}", error.message);
            }
            return output::finish(failure_exit(&error));
        }
    }
    dispatch(args.collect())
}

fn dispatch(raw: Vec<std::ffi::OsString>) -> ExitCode {
    if let [argument] = raw.as_slice() {
        match argument.to_str() {
            Some(sdk::plugin::CHANNEL) => return sdk::plugin::run(),
            Some(sdk::review::CHANNEL) => return sdk::review::run(),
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
            install_signals()?;
            run(&args)
        });
    let status = match runtime::check().and(result) {
        Ok(Outcome { output, verdict }) => {
            match output {
                Output::ReviewJson(report) => output::json(&report),
                Output::Command(value) if json => output::json(&value),
                Output::Command(value) => render(&value),
                Output::Text(text) => output::text(format_args!("{text}")),
            }
            verdict.finish(json)
        }
        Err(error) => {
            if json {
                output::json(&error.report());
            } else if error.code == error::ErrorCode::UserCancelled {
                output::error!("{}", prompt::text(&error.message));
            } else {
                output::error!("{}", prompt::text(&error.to_string()));
            }
            failure_exit(&error)
        }
    };
    output::finish(status)
}

// Return the result before rendering or assigning an exit status. The
// upstream command tests use pipes for input and a private reply file so
// reports cannot be confused with messages written by plugins or tools.
#[test]
#[ignore = "subprocess driver for src/__tests__/helpers/command.ts"]
fn command_result() {
    let Some(reply) = std::env::var_os("REGPICK_TEST_REPLY") else {
        return;
    };
    let args: Vec<String> = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let result = match run(&args).map(|result| result.output) {
        Ok(Output::Command(value)) => json!({ "result": value }),
        Ok(Output::Text(_) | Output::ReviewJson(_)) => json!({}),
        Err(error) => json!({ "error": error }),
    };
    serde_json::to_writer(std::fs::File::create_new(reply).unwrap(), &result).unwrap();
}
