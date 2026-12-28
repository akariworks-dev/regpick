//! The JavaScript boundary is a private Node entry point from the same
//! checkout. Never search the consumer project for this executable code.
use crate::error::{Error, Result};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

pub struct Host {
    child: Child,
    input: BufWriter<ChildStdin>,
    output: BufReader<ChildStdout>,
}

fn unavailable() -> Error {
    Error::new(
        "ConfigError",
        "Cannot run the JavaScript adapter. Check Node.js and the Regpick installation.",
    )
}

impl Host {
    pub fn start(root: &Path) -> Result<Self> {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist/nativeHost.mjs");
        if !script.is_file() {
            return Err(unavailable());
        }
        let mut child = Command::new("node")
            .arg(script)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| unavailable())?;
        let input = BufWriter::new(child.stdin.take().expect("piped stdin"));
        let output = BufReader::new(child.stdout.take().expect("piped stdout"));
        Ok(Self {
            child,
            input,
            output,
        })
    }

    pub fn call<T: DeserializeOwned>(&mut self, request: &impl Serialize) -> Result<T> {
        serde_json::to_writer(&mut self.input, request).map_err(|_| unavailable())?;
        self.input
            .write_all(b"\n")
            .and_then(|_| self.input.flush())
            .map_err(|_| unavailable())?;
        let mut line = Vec::new();
        self.output
            .read_until(b'\n', &mut line)
            .map_err(|_| unavailable())?;
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Failure {
            code: String,
            message: String,
        }
        #[derive(serde::Deserialize)]
        #[serde(untagged, deny_unknown_fields)]
        enum Response<T> {
            Ok { value: T },
            Err { error: Failure },
        }
        match serde_json::from_slice::<Response<T>>(&line).map_err(|_| unavailable())? {
            Response::Ok { value } => Ok(value),
            Response::Err { error } => Err(Error::new(
                match error.code.as_str() {
                    "PluginError" => "PluginError",
                    "RegistryError" => "RegistryError",
                    "InstallError" => "InstallError",
                    _ => "ConfigError",
                },
                error.message,
            )),
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
