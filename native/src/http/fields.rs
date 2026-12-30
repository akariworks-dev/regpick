//! Translate between npm's on-disk HTTP format, Fetch-style fields and
//! the shared cache policy. Do not copy the body to refresh its metadata.
use chrono::Utc;
use regpick_policy::http::{self, Body, Headers, Storage, Stored};
use reqwest::{RequestBuilder, Response, header::HeaderMap};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashMap;
use std::time::UNIX_EPOCH;

#[derive(Deserialize, Serialize)]
pub(super) struct Cached {
    pub text: String,
    #[serde(flatten)]
    pub metadata: Metadata,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Metadata {
    // The npm schema requires both fields and allows a null value.
    #[serde(deserialize_with = "Option::deserialize")]
    etag: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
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

impl Cached {
    pub fn evidence(&self) -> Stored {
        let rules = directives(&self.metadata.policy);
        Stored {
            fresh_until: self.metadata.fresh_until,
            no_store: rules.contains_key("no-store"),
            no_cache: rules.contains_key("no-cache"),
            must_revalidate: rules.contains_key("must-revalidate"),
            has_validator: nonempty(&self.metadata.etag).is_some()
                || nonempty(&self.metadata.modified).is_some(),
        }
    }

    pub fn validate(&self, mut request: RequestBuilder) -> RequestBuilder {
        if let Some(etag) = nonempty(&self.metadata.etag) {
            request = request.header("if-none-match", etag);
        }
        if let Some(modified) = nonempty(&self.metadata.modified) {
            request = request.header("if-modified-since", modified);
        }
        request
    }
}

pub(super) struct Decision {
    pub body: Body,
    pub storage: Storage,
    pub metadata: Metadata,
}

pub(super) fn evaluate(
    response: &Response,
    redirected: bool,
    conditional: Option<&Cached>,
) -> Decision {
    let status = response.status().as_u16();
    let headers = response.headers();
    let prior = conditional
        .filter(|_| status == 304)
        .map(|copy| &copy.metadata);
    let etag = header(headers, "etag").map(Cow::into_owned);
    let etag_changed = nonempty(&etag)
        .zip(prior.and_then(|m| nonempty(&m.etag)))
        .is_some_and(|(a, b)| {
            a.strip_prefix("W/").unwrap_or(a) != b.strip_prefix("W/").unwrap_or(b)
        });
    let policy = match header(headers, "cache-control") {
        Some(text) => text.into_owned(),
        None if headers.contains_key("cache-control") => "no-store".to_owned(),
        None => prior.map(|m| m.policy.clone()).unwrap_or_default(),
    };
    let rules = directives(&policy);
    let unsupported_vary = match header(headers, "vary") {
        Some(value) => {
            !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case("accept-encoding")
        }
        None => headers.contains_key("vary"),
    };
    let (body, storage) = http::response(
        status,
        Headers {
            conditional: conditional.is_some(),
            etag_changed,
            redirected,
            no_store: rules.contains_key("no-store"),
            unsupported_vary,
        },
    );
    let fresh_until = expires(headers, rules.get("max-age"));
    let metadata = Metadata {
        etag: etag.or_else(|| prior?.etag.clone()),
        modified: header(headers, "last-modified")
            .map(Cow::into_owned)
            .or_else(|| prior?.modified.clone()),
        policy,
        fresh_until,
    };
    Decision {
        body,
        storage,
        metadata,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ambiguous_cache_lifetimes_never_extend_freshness() {
        let rules = directives("No-Cache, max-age=7200, MAX-AGE=30");
        assert!(rules.contains_key("no-cache"));
        assert_eq!(seconds(rules["max-age"]), None);
        assert_eq!(seconds("\"42\""), Some(42000));
        assert_eq!(seconds("18446744073709551615"), None);
    }

    #[test]
    fn null_validators_are_distinct_from_missing_cache_fields() {
        let raw = serde_json::json!({"text":"value","etag":null,"modified":null,"policy":"max-age=300","freshUntil":100});
        let cached: Cached = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(serde_json::to_value(&cached).unwrap(), raw);
        assert!(!cached.evidence().has_validator);
        for key in ["etag", "modified"] {
            let mut broken = raw.clone();
            broken.as_object_mut().unwrap().remove(key);
            assert!(
                serde_json::from_value::<Cached>(broken).is_err(),
                "missing {key}"
            );
        }
    }

    #[test]
    fn expires_uses_origin_date_and_never_extends_an_invalid_max_age() {
        let mut h = HeaderMap::new();
        h.insert("date", "Sun, 06 Nov 1994 08:49:37 GMT".parse().unwrap());
        h.insert("expires", "Sun, 06 Nov 1994 08:59:37 GMT".parse().unwrap());
        let date = 784111777000;
        assert_eq!(expires(&h, None), date + 600_000);
        assert_eq!(expires(&h, Some(&"120")), date + 120_000);
        assert_eq!(expires(&h, Some(&"1e5")), date);
        h.insert("age", "0".parse().unwrap());
        h.append("age", "100".parse().unwrap());
        assert_eq!(expires(&h, Some(&"120")), 0);
    }
}
