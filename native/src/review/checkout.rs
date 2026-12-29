//! Collect a read-only observation in process. Release all per-project
//! compiler, filesystem and registry data before inspecting the next row.
use super::{evidence, model::Summary};
use crate::error::Result;
use crate::inspect;
use crate::interaction::Notice;
use crate::invocation::Invocation;
use crate::plan::{installation::Prepared, preview, request::Request, session::Session};
use regpick_policy::Digest;
use serde_json::Value;
use std::path::Path;

struct Observation {
    preview: Value,
    source: Option<String>,
    lock: Option<Option<Digest>>,
}

fn observe(args: &Invocation) -> Result<Observation> {
    let request = Request::parse(args)?;
    let plan = Prepared::build(Session::load(&request)?, &request)?;
    Ok(Observation {
        preview: preview::preview(&request, &plan)?,
        source: plan.session.changes.first().map(|c| c.source.clone()),
        lock: Some(plan.session.previous.hash),
    })
}

pub fn collect(
    index: usize,
    root: &Path,
    registry: &str,
    candidate: &Path,
    options: &Invocation,
) -> (Option<String>, Summary) {
    let (mut update, mut doctor) = Invocation::checkout(root, registry, candidate, options.offline);
    update.extensions = options.extensions;
    doctor.extensions = options.extensions;
    let observed = observe(&update).unwrap_or_else(|e| {
        options.ui().notify(Notice::ReviewRow(index,"Preview failed. Check the installed registry and run regpick help update in the checkout."));
        Observation {preview:e.report(),source:None,lock:None}
    });
    let inspection = match inspect::snapshot(&doctor) {
        Ok((result, current)) => {
            // With a live checkout we can additionally detect lock drift
            // between the two reads. No digest is exported in the report.
            if observed.lock.is_some_and(|lock| lock != current) && result["status"] == "ok" {
                Value::Null
            } else {
                result
            }
        }
        Err(e) => {
            options.ui().notify(Notice::ReviewRow(
                index,
                "Project inspection failed. Run regpick doctor --bases in the checkout.",
            ));
            e.report()
        }
    };
    let summary = evidence::summarize_readiness(&observed.preview, &inspection);
    (observed.source, summary.checked().unwrap_or_default())
}
