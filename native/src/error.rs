use serde::Serialize;
use serde_json::{Value, json};
use std::fmt::Display;
use std::process::ExitCode;

mod package;
use package::PackageFailure;

pub type Result<T> = std::result::Result<T, Error>;

// Presentation belongs to the terminal. Keep the public error message
// unchanged and attach guidance where the failure is diagnosed.
#[derive(Debug)]
enum Guidance {
    None,
    Hint(&'static str),
    Package(Box<PackageFailure>),
}

#[derive(Debug, Serialize)]
pub struct Error {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<Value>>,
    #[serde(skip)]
    guidance: Guidance,
    #[serde(skip)]
    pub exit: ExitCode,
}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
            guidance: Guidance::None,
            exit: ExitCode::FAILURE,
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new("ValidationError", message)
    }

    pub fn file(message: impl Into<String>) -> Self {
        Self::new("FileSystemError", message)
    }

    pub fn hint(mut self, suggestion: &'static str) -> Self {
        self.guidance = Guidance::Hint(suggestion);
        self
    }

    pub fn details(mut self, details: Value) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn with_unlock_warning(mut self, warning: &'static str) -> Self {
        self.message.push(' ');
        self.message.push_str(warning);
        if let Guidance::Package(failure) = &mut self.guidance {
            failure.unlock_warning = Some(warning);
        }
        self
    }

    pub fn is_package_failure(&self) -> bool {
        matches!(self.guidance, Guidance::Package(_))
    }

    pub fn report(&self) -> Value {
        json!({"schemaVersion":1,"status":"error","error":self})
    }
}

impl Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] ", self.code)?;
        match &self.guidance {
            Guidance::None => f.write_str(&self.message),
            Guidance::Hint(hint) => write!(f, "{}\n{hint}", self.message),
            Guidance::Package(failure) => failure.fmt(f),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::file(error.to_string())
    }
}

/// Quote control characters in single-line diagnostics, including external process names.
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
