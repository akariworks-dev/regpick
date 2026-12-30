//! Capability for executable configuration, extension callbacks and the
//! optional project type checker. Native applications start with no host.
//! The caller explicitly provides one for trusted projects.
use crate::error::{Error, ErrorCode, Result};
use crate::http::Http;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::path::Path;

pub trait ExtensionHost {
    fn invoke(&mut self, request: &Value, http: Option<&Http>) -> Result<Value>;
}

pub type Start = fn(&Path) -> Result<Box<dyn ExtensionHost>>;

#[derive(Clone, Copy, Default, Debug)]
pub struct Extensions(Option<Start>);

impl Extensions {
    pub fn new(start: Start) -> Self {
        Self(Some(start))
    }

    pub(crate) fn start(self, root: &Path) -> Result<Host> {
        let start = self.0.ok_or_else(|| Error::new(ErrorCode::ConfigError,
            "This project requires an executable extension host. Enable it only for trusted projects."))?;
        start(root).map(Host)
    }
}

pub(crate) struct Host(Box<dyn ExtensionHost>);

impl Host {
    pub fn call<T: DeserializeOwned>(&mut self, request: &impl Serialize) -> Result<T> {
        self.call_with_http(request, None)
    }

    pub fn call_with_http<T: DeserializeOwned>(
        &mut self,
        request: &impl Serialize,
        http: Option<&Http>,
    ) -> Result<T> {
        let invalid = |_| Error::new(ErrorCode::ConfigError, "Invalid extension message.");
        let request = serde_json::to_value(request).map_err(invalid)?;
        let value = self.0.invoke(&request, http)?;
        serde_json::from_value(value).map_err(invalid)
    }
}
