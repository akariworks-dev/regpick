//! Conditional HTTP reads with the npm-compatible project cache.
use crate::cache::{Cache, Kind};
use crate::error::{Error, ErrorCode, Result};
use chrono::Utc;
use fields::Cached;
use futures_util::{StreamExt, stream::FuturesUnordered};
use regpick_policy::http::{self, Body, Lookup, Storage};
use reqwest::Client;
use std::collections::VecDeque;
use std::sync::OnceLock;
use tokio::sync::Semaphore;

mod fields;
mod transport;

pub const CONCURRENCY: usize = 8;

/// Keep rejected credentials out of the error context added by callers.
pub fn label(source: &str) -> &str {
    if source.contains('@')
        && source.contains("://")
        && url::Url::parse(source)
            .ok()
            .is_none_or(|u| transport::has_userinfo(&u))
    {
        return "[redacted URL]";
    }
    source
}

pub struct Http {
    client: OnceLock<std::result::Result<Client, reqwest::Error>>,
    slots: Semaphore,
    cache: Option<Cache>,
    offline: bool,
}

impl Http {
    pub fn new(args: &crate::invocation::Invocation) -> Result<Self> {
        let offline = args.isolated || args.offline;
        let cache = !args.isolated && (args.cache || offline);
        Ok(Self {
            client: OnceLock::new(),
            slots: Semaphore::new(CONCURRENCY),
            cache: cache.then(|| Cache::new(&args.root)).transpose()?,
            offline,
        })
    }

    pub fn offline(&self) -> bool {
        self.offline
    }

    pub fn get(&self, url: &str, json: bool) -> Result<String> {
        crate::runtime::run(self.fetch(url, json))
    }

    /// Each item in a manifest batch is required. Poll all of them and
    /// return the first failure immediately, even behind a slow sibling.
    /// Successful results retain the order of the input, including aliases.
    pub fn documents<T, R>(
        &self,
        tasks: Vec<(String, T)>,
        decode: impl Fn(T, &str, Result<String>) -> Result<R>,
    ) -> Result<Vec<R>> {
        debug_assert!(tasks.len() <= CONCURRENCY);
        if tasks.is_empty() {
            return Ok(Vec::new());
        }
        let decode = &decode;
        crate::runtime::run(futures_util::future::try_join_all(tasks.into_iter().map(
            |(url, item)| async move {
                let body = self.fetch(&url, true).await;
                decode(item, &url, body)
            },
        )))
    }

    pub async fn fetch(&self, url: &str, json: bool) -> Result<String> {
        let _slot = self
            .slots
            .acquire()
            .await
            .expect("request limit is never closed");
        // Unlike Fetch, reqwest can turn userinfo into Basic authorization.
        // Check before consulting the cache or constructing the request.
        let initial = url::Url::parse(url)
            .map_err(|_| Error::new(ErrorCode::NetworkError, "Invalid registry URL."))?;
        if transport::has_userinfo(&initial) {
            return Err(Error::new(
                ErrorCode::NetworkError,
                "Registry URLs cannot contain credentials.",
            ));
        }
        let kind = if json { "JSON" } else { "text" };
        let fail = |reason: &str| {
            Error::new(
                ErrorCode::NetworkError,
                format!("Failed to fetch {kind} from: {url}. {reason}"),
            )
        };
        let valid = |text: &str| {
            !json
                || serde_json::from_str::<serde::de::IgnoredAny>(
                    text.strip_prefix('\u{feff}').unwrap_or(text),
                )
                .is_ok()
        };
        let stored = if let Some(cache) = &self.cache {
            cache
                .read(Kind::Http, url)?
                .and_then(|data| serde_json::from_str::<Cached>(&data).ok())
                .filter(|entry| valid(&entry.text))
        } else {
            None
        };
        let observed = stored.as_ref().map(Cached::evidence);
        let conditional = match http::lookup(observed, Utc::now().timestamp_millis(), self.offline)
        {
            Lookup::Serve => return Ok(stored.expect("verified cache hit").text),
            Lookup::OfflineMiss => {
                return Err(fail(
                    "No usable offline copy. Fetch this registry with --cache while online.",
                ));
            }
            Lookup::Revalidate => stored,
            Lookup::Fetch => None,
        };
        let client = self
            .client
            .get_or_init(transport::client)
            .as_ref()
            .map_err(|_| fail("Cannot initialize HTTP client."))?;
        let mut request = client.get(initial);
        if let Some(entry) = &conditional {
            request = entry.validate(request);
        }
        let (response, redirected) = transport::send(request)
            .await
            .map_err(|e| fail(&e.without_url().to_string()))?;
        let decision = fields::evaluate(&response, redirected, conditional.as_ref());
        if let Some(cache) = &self.cache
            && decision.storage == Storage::Evict
        {
            cache.forget_http(url)?;
        }
        let text = match decision.body {
            Body::Reject => {
                let status = response.status().as_u16();
                return Err(if status == 304 {
                    fail("HTTP 304 does not match the cached response.")
                } else {
                    fail(&format!("HTTP {status}"))
                });
            }
            Body::Reuse => conditional.expect("verified conditional GET").text,
            Body::Download => {
                // A new representation supersedes any stale body.
                drop(conditional);
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|e| fail(&e.without_url().to_string()))?;
                let text = String::from_utf8(bytes.into())
                    .map_err(|_| fail("Expected valid UTF-8 text."))?;
                if !valid(&text) {
                    return Err(fail("Expected valid JSON."));
                }
                text
            }
        };
        crate::runtime::check()?;
        if let Some(cache) = &self.cache
            && decision.storage == Storage::Write
        {
            let entry = Cached {
                text,
                metadata: decision.metadata,
            };
            cache.write(
                Kind::Http,
                url,
                &serde_json::to_string(&entry).expect("HTTP cache"),
            )?;
            return Ok(entry.text);
        }
        Ok(text)
    }
}

/// Poll any response that can make progress, but only admit new work as
/// the oldest responses are consumed. A required failure cancels siblings
/// immediately. A slow first response can hold at most one window of bodies.
pub fn ordered<T>(
    tasks: impl Iterator<Item = impl Future<Output = Result<T>>>,
    mut consume: impl FnMut(T) -> Result<()>,
) -> Result<()> {
    let mut tasks = tasks.enumerate().fuse();
    let mut pending = FuturesUnordered::new();
    let mut ready = VecDeque::with_capacity(CONCURRENCY);
    let mut first = 0;
    loop {
        for (index, task) in tasks.by_ref().take(CONCURRENCY - ready.len()) {
            ready.push_back(None);
            pending.push(async move { task.await.map(|body| (index, body)) });
        }
        if pending.is_empty() {
            return Ok(());
        }
        let (index, value) =
            crate::runtime::run(async { pending.next().await.expect("nonempty response window") })?;
        ready[index - first] = Some(value);
        // A visitor can itself need I/O, e.g. Git evidence for tracking a
        // remote file. Run it outside the event loop to avoid nested block_on.
        while let Some(Some(value)) = ready.pop_front_if(|slot| slot.is_some()) {
            crate::runtime::check()?;
            consume(value)?;
            first += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn completed_bodies_count_toward_the_window_until_consumed() {
        use std::cell::Cell;

        let started = Cell::new(0);
        let consumed = Cell::new(0);
        let gate = tokio::sync::Notify::new();
        let total = 3 * CONCURRENCY + 1;
        let tasks = (0..total).map(|index| {
            started.set(started.get() + 1);
            assert!(started.get() - consumed.get() <= CONCURRENCY);
            let gate = &gate;
            async move {
                if index == 0 {
                    gate.notified().await;
                } else if index == CONCURRENCY - 1 {
                    gate.notify_one();
                }
                Ok(index)
            }
        });
        ordered(tasks, |value| {
            assert_eq!(consumed.get(), value);
            consumed.set(value + 1);
            Ok(())
        })
        .unwrap();
        assert_eq!(consumed.get(), total);
    }
}
