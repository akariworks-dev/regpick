//! Fixed CLI vocabulary only. Neither help nor shell completion reads
//! project configuration, evaluates plugins or interpolates user input.
use super::{Command, Invocation};
use crate::error::{Error, Result};
use std::collections::HashMap;

fn known(command: &str) -> bool {
    Command::topics().any(|cmd| cmd.name() == command)
}

pub fn usage(args: &Invocation) -> Result<String> {
    let second = args.words.get(1).map(String::as_str);
    let topic = match args.words.first().map(String::as_str) {
        Some("help") => {
            if args.words.len() > 2
                || second.is_some_and(|s| !matches!(s, "preview" | "start") && !known(s))
            {
                return Err(Error::validation(
                    "Use regpick help start or regpick help <command>. Run regpick --help for the list.",
                ));
            }
            second.unwrap_or("")
        }
        Some("preview") => second
            .filter(|name| name.parse::<Command>().is_ok_and(Command::previewable))
            .unwrap_or("preview"),
        Some(topic) if known(topic) => topic,
        _ => "",
    };
    let topics: HashMap<&str, Vec<String>> =
        serde_json::from_str(include_str!("../../../assets/help.json")).expect("built-in usage");
    Ok(topics[topic].join("\n"))
}

pub fn completion(args: &Invocation) -> Result<String> {
    match args.words.as_slice() {
        [shell] if shell == "bash" => Ok(include_str!("../../../assets/regpick.bash").into()),
        [shell] if shell == "zsh" => Ok(include_str!("../../../assets/regpick.zsh").into()),
        _ => Err(Error::validation(
            "Use regpick completion bash or regpick completion zsh.",
        )),
    }
}

// One insertion, deletion, substitution or adjacent transposition.
// Both strings contain only ASCII letters and have bounded lengths.
fn one_edit(a: &[u8], b: &[u8]) -> bool {
    if a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    let i = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[i..], &b[i..]);
    match a.len().cmp(&b.len()) {
        std::cmp::Ordering::Less => a == &b[1..],
        std::cmp::Ordering::Greater => &a[1..] == b,
        std::cmp::Ordering::Equal => {
            !a.is_empty()
                && (a[1..] == b[1..]
                    || a.len() >= 2 && a[0] == b[1] && a[1] == b[0] && a[2..] == b[2..])
        }
    }
}

pub fn unknown(command: &str) -> Error {
    let mut matches = Command::topics()
        .map(Command::name)
        .chain(["preview", "help"])
        .filter(|s| one_edit(command.as_bytes(), s.as_bytes()));
    let suggestion = if (2..=16).contains(&command.len())
        && command.bytes().all(|c| c.is_ascii_lowercase())
        && let (Some(name), None) = (matches.next(), matches.next())
    {
        format!(" Did you mean regpick {name}?")
    } else {
        String::new()
    };
    Error::validation(format!(
        "Unknown command: {command}.{suggestion} Run regpick --help for usage."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn supported_options_stay_in_sync_with_help_and_completion() {
        for command in Command::topics() {
            let name = command.name();
            assert_eq!(name.parse::<Command>(), Ok(command));
            let args = Invocation {
                words: vec![name.into()],
                ..Invocation::default()
            };
            let text = usage(&args).unwrap();

            for flag in crate::cli::command::options(command) {
                assert!(text.contains(&format!("--{flag}")), "{name} --{flag}");
            }
            if command == Command::Demo {
                continue;
            }
            let mut expected = crate::cli::command::options(command).to_vec();
            expected.extend(["cwd", "help"]);
            expected.sort_unstable();
            for shell in [
                include_str!("../../../assets/regpick.bash"),
                include_str!("../../../assets/regpick.zsh"),
            ] {
                let route = format!("{name}|{name}:*) choices=(");
                let mut actual = shell
                    .lines()
                    .find_map(|line| line.trim().strip_prefix(&route))
                    .and_then(|line| line.strip_suffix(") ;;"))
                    .unwrap_or_else(|| panic!("missing completion for {name}"))
                    .split_whitespace()
                    .map(|option| option.strip_prefix("--").expect("long option"))
                    .collect::<Vec<_>>();
                actual.sort_unstable();
                assert_eq!(actual, expected, "completion for {name}");
            }
        }
    }
}
