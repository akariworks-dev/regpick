//! Stdout belongs to the downstream consumer. A closed pipe must not
//! unwind the writer or mask the result of a command. Keep the first
//! output error until all project locks and child processes are released.
use serde::Serialize;
use std::fmt;
use std::io::{self, BufWriter, Write};
use std::process::ExitCode;
use std::sync::OnceLock;

static FAILURE: OnceLock<io::Error> = OnceLock::new();

fn write(render: impl FnOnce(io::StdoutLock<'_>) -> io::Result<()>) {
    if FAILURE.get().is_none()
        && let Err(error) = render(io::stdout().lock())
    {
        let _ = FAILURE.set(error);
    }
}

pub fn text(message: fmt::Arguments<'_>) {
    write(|mut out| out.write_fmt(message));
}

pub fn diagnostic(message: fmt::Arguments<'_>) {
    let _ = writeln!(io::stderr().lock(), "{message}");
}

pub fn json(value: &impl Serialize) {
    write(|out| {
        let mut writer = BufWriter::new(out);
        serde_json::to_writer(&mut writer, value)?;
        writer.write_all(b"\n")?;
        writer.flush()
    });
}

pub fn finish(status: ExitCode) -> ExitCode {
    write(|mut out| out.flush());
    if let Some(error) = FAILURE.get()
        && error.kind() != io::ErrorKind::BrokenPipe
    {
        diagnostic(format_args!(
            "[FileSystemError] Cannot write command output. {error}"
        ));
        return ExitCode::FAILURE;
    }
    status
}

macro_rules! line {
    ($($arg:tt)*) => {
        $crate::output::text(format_args!("{}\n", format_args!($($arg)*)))
    };
}

macro_rules! error {
    ($($arg:tt)*) => {
        $crate::output::diagnostic(format_args!($($arg)*))
    };
}

pub(crate) use {error, line};
