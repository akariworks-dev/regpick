//! HTTP cache decisions. The adapter supplies a validated payload, parsed
//! fields and the observed redirect history. Only a complete, decoded
//! response can be written to disk.
use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, Debug)]
pub struct Stored {
    pub fresh_until: i64,
    pub no_store: bool,
    pub no_cache: bool,
    pub must_revalidate: bool,
    pub has_validator: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lookup {
    Serve,
    Revalidate,
    Fetch,
    OfflineMiss,
}

/// A missing entry includes entries that failed the checksum, format or
/// payload checks. Such entries must not contribute validators.
pub fn lookup(entry: Option<Stored>, now: i64, offline: bool) -> (r: Lookup)
    ensures
        (r == Lookup::Serve) == (entry.is_some() && !entry.unwrap().no_store
            && !entry.unwrap().no_cache && (entry.unwrap().fresh_until > now || (offline
            && !entry.unwrap().must_revalidate))),
        (r == Lookup::Revalidate) == (!offline && r != Lookup::Serve && entry.is_some()
            && !entry.unwrap().no_store && entry.unwrap().has_validator),
        (r == Lookup::OfflineMiss) == (offline && r != Lookup::Serve),
        (r == Lookup::Fetch || r == Lookup::Revalidate) == (!offline && r != Lookup::Serve),
{
    match entry {
        Some(copy) if !copy.no_store && !copy.no_cache && (copy.fresh_until > now || (offline
            && !copy.must_revalidate)) => Lookup::Serve,
        _ if offline => Lookup::OfflineMiss,
        Some(copy) if !copy.no_store && copy.has_validator => Lookup::Revalidate,
        _ => Lookup::Fetch,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Headers {
    pub conditional: bool,
    pub etag_changed: bool,
    pub redirected: bool,
    pub no_store: bool,
    pub unsupported_vary: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Body {
    Download,
    Reuse,
    Reject,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Storage {
    Write,
    Evict,
    Keep,
}

/// A partial or empty HTTP success (e.g. 206 or 204) cannot replace a
/// source file. A rejected validator also disqualifies the offline copy.
pub fn response(status: u16, h: Headers) -> (r: (Body, Storage))
    ensures
        (r.0 == Body::Download) == (status == 200),
        (r.0 == Body::Reuse) == (status == 304 && h.conditional && !h.redirected
            && !h.etag_changed),
        (r.1 == Storage::Write) == (r.0 != Body::Reject && !h.redirected && !h.no_store
            && !h.unsupported_vary),
        (r.1 == Storage::Evict) == (h.redirected || h.no_store || h.unsupported_vary || (status
            == 304 && r.0 == Body::Reject) || status == 401 || status == 403 || status == 404
            || status == 410),
        r.1 == Storage::Keep ==> r.0 == Body::Reject,
{
    let body = if status == 200 {
        Body::Download
    } else if status == 304 {
        if !h.conditional || h.redirected || h.etag_changed {
            return (Body::Reject, Storage::Evict);
        }
        Body::Reuse
    } else {
        Body::Reject
    };
    let storage = if h.redirected || h.no_store || h.unsupported_vary
        || matches!(status, 401 | 403 | 404 | 410) {
        Storage::Evict
    } else if matches!(body, Body::Reject) {
        Storage::Keep
    } else {
        Storage::Write
    };
    (body, storage)
}

} // verus!
