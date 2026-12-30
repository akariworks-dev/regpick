//! Reqwest exposes the final URL. We also need Fetch's "redirected"
//! flag, even when a redirect chain ends at the original URL.
use reqwest::{Client, Error, RequestBuilder, Response, redirect::Policy};
use std::cell::Cell;
use std::time::Duration;

// One client multiplexes several futures on a single thread. Scope the
// marker to the future being polled so one hop cannot affect a sibling.
tokio::task_local! {
    static REDIRECTED: Cell<bool>;
}

pub(super) fn has_userinfo(url: &url::Url) -> bool {
    !url.username().is_empty() || url.password().is_some()
}

pub(super) fn client() -> Result<Client, Error> {
    let limit = Policy::limited(20);
    Client::builder()
        .redirect(Policy::custom(move |attempt| {
            if has_userinfo(attempt.url()) {
                return attempt.error("Registry redirects cannot contain credentials.");
            }
            if REDIRECTED.try_with(|flag| flag.set(true)).is_err() {
                // A request outside the scope must not follow silently.
                return attempt.stop();
            }
            limit.redirect(attempt)
        }))
        .referer(false)
        .timeout(Duration::from_secs(15))
        .user_agent(format!("regpick/{}", crate::version()))
        .build()
}

pub(super) async fn send(request: RequestBuilder) -> Result<(Response, bool), Error> {
    REDIRECTED
        .scope(Cell::new(false), async {
            let response = request.send().await?;
            Ok((response, REDIRECTED.with(Cell::get)))
        })
        .await
}
