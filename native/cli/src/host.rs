//! The JavaScript boundary is a private Node entry point from the same
//! installation. Never search the consumer project for this executable code.
use crate::error::{Error, ErrorCode, Result};
use crate::runtime;
use futures_util::{StreamExt, stream::FuturesUnordered};
use regpick_core::Http;
use regpick_core::extensions::ExtensionHost;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

const SHUTDOWN: Duration = Duration::from_millis(350);

pub fn start(root: &Path) -> Result<Box<dyn ExtensionHost>> {
    Ok(Box::new(Host::start(root)?))
}

struct Host {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

fn unavailable() -> Error {
    Error::new(
        ErrorCode::ConfigError,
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
                runtime::Cancellation::current().cancel();
                ErrorCode::UserCancelled
            }
            "PluginError" => ErrorCode::PluginError,
            "RegistryError" => ErrorCode::RegistryError,
            "InstallError" => ErrorCode::InstallError,
            _ => ErrorCode::ConfigError,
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

// npm may hoist the platform dependency or keep it under a pnpm store.
// The launcher supplies its own root and Node executable once, before
// dispatch. Never infer either from the project or a runtime override.
static INSTALLATION: std::sync::OnceLock<Adapter> = std::sync::OnceLock::new();

#[derive(Debug, PartialEq)]
struct Adapter {
    node: PathBuf,
    script: PathBuf,
}

fn installed(root: &Path, node: &Path) -> Option<Adapter> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Installation {
        name: String,
        version: String,
        regpick_native: u32,
    }
    if !root.is_absolute() || !node.is_absolute() || !node.is_file() {
        return None;
    }
    let bytes = std::fs::read(root.join("package.json")).ok()?;
    let p: Installation = serde_json::from_slice(&bytes).ok()?;
    if p.name != "regpick" || p.version != crate::version() || p.regpick_native != 1 {
        return None;
    }
    let script = root.join("dist/nativeHost.mjs");
    script.is_file().then(|| Adapter {
        node: node.into(),
        script,
    })
}

pub fn install(root: &Path, node: &Path) -> Result<()> {
    let adapter = installed(root, node).ok_or_else(unavailable)?;
    INSTALLATION.set(adapter).map_err(|_| unavailable())
}

fn adapter() -> Result<(&'static Path, PathBuf)> {
    if let Some(adapter) = INSTALLATION.get() {
        return Ok((&adapter.node, adapter.script.clone()));
    }
    // Cargo's uninstalled development and test binaries can run extensions
    // inside the checkout. Shipped release binaries have no such fallback.
    #[cfg(any(test, debug_assertions))]
    {
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .ok_or_else(unavailable)?;
        let target = checkout.join(option_env!("CARGO_TARGET_DIR").unwrap_or("target"));
        let exe = std::env::current_exe()?.canonicalize()?;
        let script = checkout.join("dist/nativeHost.mjs");
        if exe.starts_with(target.canonicalize().map_err(|_| unavailable())?) && script.is_file() {
            return Ok((Path::new("node"), script));
        }
    }
    Err(unavailable())
}

impl Host {
    pub fn start(root: &Path) -> Result<Self> {
        let (node, script) = adapter()?;
        runtime::run(async {
            let mut child = Command::new(node)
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
        {
            error.child_status = std::num::NonZeroU8::new(code);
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

    /// Keep reading the pipe while callbacks compete for HTTP permits. A
    /// plugin can complete before its speculative requests. Returning drops
    /// those futures before the next invocation can receive any replies.
    async fn exchange(&mut self, request: &impl Serialize, http: Option<&Http>) -> Result<Value> {
        self.send(request).await?;
        let mut requests = FuturesUnordered::new();
        let mut line = Vec::new();
        loop {
            tokio::select! {
                n = self.output.read_until(b'\n', &mut line) => {
                    if n.map_err(|_|unavailable())? == 0 {
                        return Err(self.closed().await);
                    }
                    match serde_json::from_slice::<Response<Value>>(&line).map_err(|_| unavailable())? {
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

impl ExtensionHost for Host {
    fn invoke(&mut self, request: &Value, http: Option<&Http>) -> Result<Value> {
        runtime::run(self.exchange(request, http))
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
        let node = std::env::current_exe().unwrap();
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
        assert_eq!(installed(root, &node), None);
        write_manifest("0.0.0", 1);
        assert_eq!(installed(root, &node), None);
        write_manifest(crate::version(), 2);
        assert_eq!(installed(root, &node), None);
        write_manifest(crate::version(), 1);
        assert_eq!(installed(root, &node).unwrap().script, script);
        assert_eq!(installed(root, Path::new("node")), None);
        assert_eq!(installed(Path::new("."), &node), None);
        fs::remove_file(script).unwrap();
        assert_eq!(installed(root, &node), None);
    }
}
