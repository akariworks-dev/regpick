//! Conditional HTTP reads with the npm-compatible project cache.
use crate::cache::{Cache, Kind};
use crate::error::{Error, Result};
use chrono::Utc;
use futures_util::{StreamExt, stream::FuturesUnordered};
use reqwest::{Client, header::HeaderMap};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;
use tokio::sync::Semaphore;

mod transport;

pub const CONCURRENCY: usize = 8;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Cached {
    text: String,
    etag: Option<String>,
    modified: Option<String>,
    policy: String,
    fresh_until: i64,
}

fn directives(policy: &str) -> HashMap<String, &str> {
    let mut rules = HashMap::new();
    for part in policy.split(',') {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        rules
            .entry(key.trim().to_ascii_lowercase())
            .and_modify(|v| *v = "")
            .or_insert(value.trim());
    }
    rules
}

fn seconds(value: &str) -> Option<i64> {
    let decimal = value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .unwrap_or(value);
    if !decimal.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    decimal
        .parse::<i64>()
        .ok()?
        .checked_mul(1000)
        .filter(|v| *v <= 9_007_199_254_740_991)
}

// Match Fetch's Headers.get rather than picking the first field. For
// example, multiple Age fields do not represent a valid freshness bound.
fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<Cow<'a, str>> {
    let mut fields = headers.get_all(name).iter();
    let mut value = Cow::Borrowed(fields.next()?.to_str().ok()?);
    for field in fields {
        let combined = value.to_mut();
        combined.push_str(", ");
        combined.push_str(field.to_str().ok()?);
    }
    Some(value)
}

fn nonempty(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

fn expires(headers: &HeaderMap, max_age: Option<&&str>) -> i64 {
    let date = |name| {
        let time = httpdate::parse_http_date(&header(headers, name)?).ok()?;
        i64::try_from(time.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
    };
    let now = Utc::now().timestamp_millis();
    let age = match header(headers, "age") {
        Some(value) => match seconds(&value) {
            Some(ms) => ms,
            None => return 0,
        },
        None if headers.contains_key("age") => return 0,
        None => 0,
    };
    let sent = date("date").unwrap_or(now);
    let start = sent.min(now - age);
    match max_age {
        Some(value) => start + seconds(value).unwrap_or_default(),
        None => date("expires").map_or(0, |expiry| start + expiry - sent),
    }
}

pub struct Http {
    client: OnceLock<std::result::Result<Client, reqwest::Error>>,
    slots: Semaphore,
    cache: Option<Cache>,
    offline: bool,
}

impl Http {
    pub fn new(args: &crate::cli::Args) -> Result<Self> {
        let offline = args.isolated || args.has("offline");
        let cache = !args.isolated && (args.has("cache") || offline);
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
        let kind = if json { "JSON" } else { "text" };
        let fail = |reason: &str| {
            Error::new(
                "NetworkError",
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
        let mut stored = None;
        if let Some(cache) = &self.cache
            && let Some(data) = cache.read(Kind::Http, url)?
            && let Ok(entry) = serde_json::from_str::<Cached>(&data)
        {
            let rules = directives(&entry.policy);
            if !rules.contains_key("no-store") && valid(&entry.text) {
                if !rules.contains_key("no-cache")
                    && (entry.fresh_until > Utc::now().timestamp_millis()
                        || (self.offline && !rules.contains_key("must-revalidate")))
                {
                    return Ok(entry.text);
                }
                stored = Some(entry);
            }
        }
        if self.offline {
            return Err(fail(
                "No usable offline copy. Fetch this registry with --cache while online.",
            ));
        }
        let client = self
            .client
            .get_or_init(transport::client)
            .as_ref()
            .map_err(|_| fail("Cannot initialize HTTP client."))?;
        let initial = url::Url::parse(url).map_err(|_| fail("Invalid URL."))?;
        let mut request = client.get(initial);
        let mut conditional = false;
        if let Some(entry) = &stored {
            if let Some(etag) = nonempty(&entry.etag) {
                request = request.header("if-none-match", etag);
                conditional = true;
            }
            if let Some(modified) = nonempty(&entry.modified) {
                request = request.header("if-modified-since", modified);
                conditional = true;
            }
        }
        let (response, redirected) = transport::send(request)
            .await
            .map_err(|e| fail(&e.without_url().to_string()))?;
        let status = response.status().as_u16();
        let headers = response.headers();
        let etag = header(headers, "etag").map(Cow::into_owned);
        if status == 304 {
            let mismatch = nonempty(&etag)
                .zip(stored.as_ref().and_then(|e| nonempty(&e.etag)))
                .is_some_and(|(a, b)| {
                    a.strip_prefix("W/").unwrap_or(a) != b.strip_prefix("W/").unwrap_or(b)
                });
            if !conditional || redirected || mismatch {
                if let Some(cache) = &self.cache {
                    cache.forget_http(url)?;
                }
                return Err(fail("HTTP 304 does not match the cached response."));
            }
        } else {
            stored = None;
        }
        let policy = match header(headers, "cache-control") {
            Some(text) => text.into_owned(),
            None if headers.contains_key("cache-control") => "no-store".to_owned(),
            None => stored
                .as_ref()
                .map(|e| e.policy.clone())
                .unwrap_or_default(),
        };
        let rules = directives(&policy);
        let vary = match header(headers, "vary") {
            Some(value) => {
                value.trim().is_empty() || value.trim().eq_ignore_ascii_case("accept-encoding")
            }
            None => !headers.contains_key("vary"),
        };
        let reusable = !redirected && vary && !rules.contains_key("no-store");
        if let Some(cache) = &self.cache
            && (!reusable || matches!(status, 401 | 403 | 404 | 410))
        {
            cache.forget_http(url)?;
        }
        let fresh_until = expires(headers, rules.get("max-age"));
        let modified = header(headers, "last-modified")
            .map(Cow::into_owned)
            .or_else(|| stored.as_ref()?.modified.clone());
        let etag = etag.or_else(|| stored.as_ref()?.etag.clone());
        let text = if let Some(previous) = stored {
            previous.text
        } else {
            if status != 200 {
                return Err(fail(&format!("HTTP {status}")));
            }
            let bytes = response
                .bytes()
                .await
                .map_err(|e| fail(&e.without_url().to_string()))?;
            let text =
                String::from_utf8(bytes.into()).map_err(|_| fail("Expected valid UTF-8 text."))?;
            if !valid(&text) {
                return Err(fail("Expected valid JSON."));
            }
            text
        };
        crate::runtime::check()?;
        if let Some(cache) = &self.cache
            && reusable
        {
            let entry = Cached {
                text,
                etag,
                modified,
                policy,
                fresh_until,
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

    #[test]
    fn ambiguous_cache_lifetimes_never_extend_freshness() {
        let rules = directives("No-Cache, max-age=7200, MAX-AGE=30");
        assert!(rules.contains_key("no-cache"));
        assert_eq!(seconds(rules["max-age"]), None);
        assert_eq!(seconds("\"42\""), Some(42000));
        assert_eq!(seconds("18446744073709551615"), None);
    }
}
