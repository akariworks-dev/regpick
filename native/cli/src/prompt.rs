//! Terminal adapter. No prompts run in pipelines, JSON output or previews
//! that already have a complete selection. Labels are inert terminal text;
//! actual values are typed IDs and never parsed back from the display.
use crate::error::{Error, ErrorCode, Result};
use regex::Regex;
use std::io::{self, IsTerminal};
use std::sync::LazyLock;

pub fn interactive() -> bool {
    io::stdin().is_terminal() && io::stdout().is_terminal() && io::stderr().is_terminal()
}

pub fn guided() -> bool {
    interactive() && std::env::var("CI").map_or(true, |s| s.is_empty() || s == "false")
}

pub fn cancelled(message: impl Into<String>) -> Error {
    Error::new(ErrorCode::UserCancelled, message)
}

// console switches to raw mode for one key at a time. A Ctrl-C typed
// while cliclack renders a question must also reach its Cancel state,
// so the caller can unwind and release the project lock.
#[cfg(unix)]
struct Question(rustix::termios::Termios);

#[cfg(unix)]
impl Question {
    fn begin() -> io::Result<Self> {
        use rustix::termios::{LocalModes, OptionalActions, tcgetattr, tcsetattr};
        let original = tcgetattr(io::stdin())?;
        let mut settings = original.clone();
        settings
            .local_modes
            .remove(LocalModes::ISIG | LocalModes::ECHO | LocalModes::ICANON);
        tcsetattr(io::stdin(), OptionalActions::Now, &settings)?;
        Ok(Self(original))
    }
}

#[cfg(unix)]
impl Drop for Question {
    fn drop(&mut self) {
        use rustix::termios::{OptionalActions, tcsetattr};
        let _ = tcsetattr(io::stdin(), OptionalActions::Now, &self.0);
    }
}

fn answer<T>(ask: impl FnOnce() -> io::Result<T>) -> Result<T> {
    #[cfg(unix)]
    let _mode = Question::begin()?;
    ask().map_err(|e| match e.kind() {
        io::ErrorKind::Interrupted => cancelled("User cancelled"),
        io::ErrorKind::NotConnected => Error::validation("An interactive terminal is required."),
        _ => Error::file(format!("Cannot read terminal input. {e}")),
    })
}

pub fn text(value: &str) -> String {
    static ESCAPES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?:\x1b\]|\u{009d})[^\x07\x1b\u{009c}]*(?:\x07|\x1b\\|\u{009c}|$)|(?:\x1b\[|\u{009b})[0-?]*[ -/]*[@-~]|\x1b[@-_]"
    ).unwrap()
    });
    ESCAPES
        .replace_all(value, "")
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}

pub fn label(value: &str) -> String {
    text(value).replace(['\t', '\n', '\u{2028}', '\u{2029}'], " ")
}

pub fn confirm(question: &str, initial: bool) -> Result<bool> {
    answer(|| {
        cliclack::confirm(label(question))
            .initial_value(initial)
            .interact()
    })
}

pub fn approve(question: &str, initial: bool, declined: &str) -> Result<()> {
    if confirm(question, initial)? {
        Ok(())
    } else {
        Err(cancelled(declined))
    }
}

pub fn input(question: &str) -> Result<String> {
    answer(|| cliclack::input(label(question)).required(true).interact())
}

pub fn input_or(question: &str, default: &str) -> Result<String> {
    answer(|| {
        cliclack::input(label(question))
            .placeholder(default)
            .default_input(default)
            .interact()
    })
}

pub fn select<T: Clone + Eq>(question: &str, choices: &[(T, &str, &str)]) -> Result<T> {
    let mut prompt = cliclack::select(label(question)).max_rows(10);
    for (id, name, hint) in choices {
        prompt = prompt.item(id.clone(), label(name), label(hint));
    }
    answer(|| prompt.interact())
}

pub fn multiselect<'a>(
    question: &str,
    required: bool,
    choices: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Result<Vec<usize>> {
    let mut prompt = cliclack::multiselect(label(question))
        .required(required)
        .max_rows(12);
    let mut count = 0;
    for (i, (name, hint)) in choices.into_iter().enumerate() {
        count += 1;
        prompt = prompt.item(i, label(name), label(hint));
    }
    if count == 0 {
        return Ok(vec![]);
    }
    if count > 12 {
        prompt = prompt.filter_mode();
    }
    answer(|| prompt.interact())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn untrusted_prompts_cannot_set_titles_or_create_rows() {
        assert_eq!(
            label("a\u{1b}]0;title\u{7}\n\tb\u{9d}title\u{9c}\u{1b}[2J!"),
            "a  b!"
        );
        assert_eq!(text("x\r\nλ\t\u{009b}31m🎉"), "x\nλ\t🎉");
    }
}
