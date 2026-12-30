use serde::Serialize;
use serde_json::{Value, json};
use std::fmt::Display;
use std::num::NonZeroU8;

mod package;
use package::PackageFailure;

pub type Result<T> = std::result::Result<T, Error>;

/// Stable diagnostic codes shared with the v1 JSON result contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, strum::Display, strum::VariantArray)]
#[non_exhaustive]
pub enum ErrorCode {
    ConfigError,
    RegistryError,
    InstallError,
    UserCancelled,
    ValidationError,
    RuntimeError,
    FileSystemError,
    JsonError,
    NetworkError,
    PluginError,
}

#[derive(Debug, Serialize)]
pub struct Error {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<Value>>,
    #[serde(skip)]
    hint: Option<&'static str>,
    #[serde(skip)]
    package_failure: Option<Box<PackageFailure>>,
    /// An extension process may have reported its own failure status.
    /// The caller decides how to map it to a process exit.
    #[serde(skip)]
    pub child_status: Option<NonZeroU8>,
}

impl Error {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
            hint: None,
            package_failure: None,
            child_status: None,
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::ValidationError, message)
    }

    pub fn file(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::FileSystemError, message)
    }

    pub fn hint(mut self, suggestion: &'static str) -> Self {
        self.hint = Some(suggestion);
        self
    }

    pub fn details(mut self, details: Value) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn with_unlock_warning(mut self, warning: &'static str) -> Self {
        self.message.push(' ');
        self.message.push_str(warning);
        if let Some(failure) = &mut self.package_failure {
            failure.unlock_warning = Some(warning);
        }
        self
    }

    /// A package command failed or was interrupted after lockfile publication.
    /// An installation error while constructing a plan has no such evidence.
    pub fn is_package_failure(&self) -> bool {
        self.package_failure.is_some()
    }

    pub fn report(&self) -> Value {
        json!({"schemaVersion":1,"status":"error","error":self})
    }
}

impl Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] ", self.code)?;
        if let Some(failure) = &self.package_failure {
            return failure.fmt(f);
        }
        f.write_str(&self.message)?;
        if let Some(hint) = self.hint {
            write!(f, "\n{hint}")?;
        }
        Ok(())
    }
}

impl std::error::Error for Error {}

#[test]
fn all_diagnostic_codes_match_the_published_schema() {
    use strum::VariantArray;
    let schema: Value =
        serde_json::from_str(include_str!("../../regpick.result.schema.json")).unwrap();
    let codes = schema["anyOf"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|branch| branch.pointer("/properties/error/properties/code/enum"))
        .expect("v1 diagnostic code enum");
    assert_eq!(&json!(ErrorCode::VARIANTS), codes);
    for &code in ErrorCode::VARIANTS {
        let error = Error::new(code, "diagnostic");
        assert_eq!(error.report()["error"]["code"], code.to_string());
        assert!(!error.is_package_failure());
    }
}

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
