use serde::Serialize;
use serde_json::{Value, json};
use std::fmt::Display;
use std::process::ExitCode;

mod package;
use package::PackageFailure;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Serialize)]
pub struct Error {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<Value>>,
    #[serde(skip)]
    package: Option<Box<PackageFailure>>,
    #[serde(skip)]
    pub exit: ExitCode,
}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
            package: None,
            exit: ExitCode::FAILURE,
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new("ValidationError", message)
    }

    pub fn file(message: impl Into<String>) -> Self {
        Self::new("FileSystemError", message)
    }

    pub fn details(mut self, details: Value) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn with_unlock_warning(mut self, warning: &'static str) -> Self {
        self.message.push(' ');
        self.message.push_str(warning);
        if let Some(failure) = &mut self.package {
            failure.unlock_warning = Some(warning);
        }
        self
    }

    pub fn report(&self) -> Value {
        json!({"schemaVersion":1,"status":"error","error":self})
    }
}

impl Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] ", self.code)?;
        match &self.package {
            Some(failure) => failure.fmt(f),
            None => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::file(error.to_string())
    }
}
