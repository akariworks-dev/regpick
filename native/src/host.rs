//! The JavaScript boundary is a private Node entry point from the same
//! installation. Never search the consumer project for this executable code.
use crate::error::{Error, Result};
use crate::http::Http;
use crate::runtime;
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

const SHUTDOWN: Duration = Duration::from_millis(350);

pub struct Host {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

fn unavailable() -> Error {
    Error::new(
        "ConfigError",
        "Cannot run the JavaScript adapter. Check Node.js and the Regpick installation.",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Failure {
    code: String,
    message: String,
}

impl From<Failure> for Error {
    fn from(error: Failure) -> Self {
        let code = match error.code.as_str() {
            "UserCancelled" => {
                runtime::interrupt();
                "UserCancelled"
            }
            "PluginError" => "PluginError",
            "RegistryError" => "RegistryError",
            "InstallError" => "InstallError",
            _ => "ConfigError",
        };
        Error::new(code, error.message)
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Response<T> {
    Ok { value: T },
    Err { error: Failure },
    Fetch { request: u64, url: String },
}

#[derive(Serialize)]
struct Reply {
    reply: u64,
    text: Option<String>,
}

async fn fetch(http: &Http, reply: u64, url: String) -> Reply {
    let text = match url::Url::parse(&url) {
        Ok(u) if matches!(u.scheme(), "http" | "https") => http.fetch(&url, false).await.ok(),
        _ => None,
    };
    Reply { reply, text }
}

/// Resolve from the real executable, which npm normally symlinks into
/// .bin. Only Cargo outputs within the checkout can use a development
/// adapter. A relocated binary must never run code left at its build path.
fn adapter(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let package = if dir.ends_with("bin") {
        let root = dir.parent()?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Installation {
            name: String,
            version: String,
            regpick_native: u32,
        }
        let bytes = std::fs::read(root.join("package.json")).ok()?;
        let p: Installation = serde_json::from_slice(&bytes).ok()?;
        if p.name != "regpick" || p.version != crate::version() || p.regpick_native != 1 {
            return None;
        }
        root
    } else {
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).parent()?;
        let target = checkout.join(option_env!("CARGO_TARGET_DIR").unwrap_or("target"));
        if !exe.starts_with(target.canonicalize().ok()?) {
            return None;
        }
        checkout
    };
    let script = package.join("dist/nativeHost.mjs");
    script.is_file().then_some(script)
}

impl Host {
    pub fn start(root: &Path) -> Result<Self> {
        let exe = std::env::current_exe().map_err(|_| unavailable())?;
        let script =
            adapter(&exe.canonicalize().map_err(|_| unavailable())?).ok_or_else(unavailable)?;
        runtime::run(async {
            let mut child = Command::new("node")
                .arg(script)
                .current_dir(root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| unavailable())?;
            let input = child.stdin.take().expect("piped stdin");
            let output = BufReader::new(child.stdout.take().expect("piped stdout"));
            Ok(Self {
                child,
                input,
                output,
            })
        })
    }

    /// A plugin can end its own Node process. Preserve an explicit failure
    /// code after reaping it, but never accept EOF as a successful reply.
    /// A closed stdout alone is not evidence that the process is dead.
    async fn closed(&mut self) -> Error {
        let mut error = unavailable();
        if let Ok(Ok(status)) = tokio::time::timeout(SHUTDOWN, self.child.wait()).await
            && let Some(code) = status.code().and_then(|code| u8::try_from(code).ok())
            && code != 0
        {
            error.exit = code.into();
        }
        error
    }

    async fn send(&mut self, data: &impl Serialize) -> Result<()> {
        let mut bytes = serde_json::to_vec(data).map_err(|_| unavailable())?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|_| unavailable())
    }

    pub fn call<T: DeserializeOwned>(&mut self, request: &impl Serialize) -> Result<T> {
        self.call_with_http(request, None)
    }

    pub fn call_with_http<T: DeserializeOwned>(
        &mut self,
        request: &impl Serialize,
        http: Option<&Http>,
    ) -> Result<T> {
        runtime::run(self.exchange(request, http))
    }

    /// Keep reading the pipe while callbacks compete for HTTP permits. A
    /// plugin can complete before its speculative requests. Returning drops
    /// those futures before the next invocation can receive any replies.
    async fn exchange<T: DeserializeOwned>(
        &mut self,
        request: &impl Serialize,
        http: Option<&Http>,
    ) -> Result<T> {
        self.send(request).await?;
        let mut requests = FuturesUnordered::new();
        let mut line = Vec::new();
        loop {
            tokio::select! {
                n = self.output.read_until(b'\n', &mut line) => {
                    if n.map_err(|_|unavailable())? == 0 {
                        return Err(self.closed().await);
                    }
                    match serde_json::from_slice::<Response<T>>(&line).map_err(|_| unavailable())? {
                        Response::Ok { value } => return Ok(value),
                        Response::Err { error } => return Err(error.into()),
                        Response::Fetch { request, url } =>
                            requests.push(fetch(http.ok_or_else(unavailable)?, request, url)),
                    }
                    line.clear();
                }
                Some(reply) = requests.next(), if !requests.is_empty() => self.send(&reply).await?,
            }
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        runtime::finish(async {
            if runtime::check().is_err() {
                let _ = tokio::time::timeout(SHUTDOWN, async {
                    let _ = self.input.write_all(b"{\"cancel\":true}\n").await;
                    let _ = self.input.shutdown().await;
                    let _ = self.child.wait().await;
                })
                .await;
            }
            let _ = self.child.kill().await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_a_matching_installation_can_supply_a_relocated_adapter() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let script = root.join("dist/nativeHost.mjs");
        let binary = root.join("bin/regpick");
        let write_manifest = |version: &str, protocol: i32| {
            fs::write(
                root.join("package.json"),
                serde_json::json!({
                    "name":"regpick", "version":version, "regpickNative":protocol
                })
                .to_string(),
            )
            .unwrap();
        };
        fs::create_dir(root.join("dist")).unwrap();
        fs::write(&script, "").unwrap();
        assert_eq!(adapter(&binary), None);
        write_manifest("0.0.0", 1);
        assert_eq!(adapter(&binary), None);
        write_manifest(crate::version(), 2);
        assert_eq!(adapter(&binary), None);
        write_manifest(crate::version(), 1);
        assert_eq!(adapter(&binary), Some(script));
        assert_eq!(adapter(&root.join("regpick")), None);
    }
}
