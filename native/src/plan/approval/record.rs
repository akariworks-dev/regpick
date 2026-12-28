//! Tracking and removal have no package execution. They bind every file
//! inspected, including existing owners and files that the writer leaves alone.
use super::{Canonical, Next, Rows, inputs, project, relative, target};
use crate::plan::{project::Operation, remove::RemovalPlan, session::Session, track::Verified};
use crate::transaction::Mutation;
use regpick_policy::Digest;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;

#[derive(Default)]
pub(in crate::plan) struct Tracking {
    candidates: Vec<Value>,
    originals: HashMap<String, Option<Digest>>,
}

impl Tracking {
    pub fn capture(&mut self, session: &Session, history: bool) {
        for c in &session.changes {
            let files = c
                .files
                .iter()
                .map(|f| {
                    let mut before =
                        json!({"resolved":f.resolved,"hash":f.before.map(hex::encode)});
                    if history && !c.previous {
                        before["installationHash"] = json!(f.original.map(hex::encode));
                        self.originals.insert(f.path.clone(), f.original);
                    }
                    json!({"path":f.path,"before":before,"hash":hex::encode(f.incoming)})
                })
                .collect();
            let mut candidate = json!({"record":c.record});
            candidate["files"] = Value::Array(files);
            self.candidates.push(candidate);
        }
    }

    pub fn id(self, root: &Path, op: &Operation, report: &Value, verified: &Verified) -> Digest {
        // Field declaration order matches canonical JSON. Only dynamic
        // objects require sorting. Display diffs never enter an approval.
        #[derive(Serialize)]
        struct Evidence<'a, T, U> {
            candidates: Canonical<'a>,
            command: &'static str,
            commit: &'a Value,
            components: T,
            config: Canonical<'a>,
            format: &'static str,
            inputs: Canonical<'a>,
            next: Next<'a>,
            previous: Option<String>,
            request: Canonical<'a>,
            targets: U,
        }
        let plan = &verified.plan;
        let session = &plan.session;
        let components = report["components"]
            .as_array()
            .expect("classified components");
        let evidence = Evidence {
            candidates: Canonical(&Value::Array(self.candidates)),
            command: "track",
            commit: &report["commit"],
            components: Rows(components, |c: &Value| {
                let mut item = c.clone();
                for f in item["files"].as_array_mut().expect("tracked files") {
                    f.as_object_mut().expect("tracked file").swap_remove("diff");
                }
                item
            }),
            config: Canonical(&project(session)),
            format: "regpick.operation.v1",
            inputs: Canonical(&inputs(&session.inputs, root)),
            next: Next(&plan.next),
            previous: session.previous.hash.map(hex::encode),
            request: Canonical(&json!(op)),
            targets: Rows(&verified.checks, |t: &crate::transaction::Target| {
                let mut row = target(root, t);
                if let Some(hash) = self.originals.get(&t.path) {
                    row["before"]["installationHash"] = json!(hash.map(hex::encode));
                }
                row
            }),
        };
        crate::hash::json_digest(&evidence)
    }
}

pub(in crate::plan) fn removal(root: &Path, op: &Operation, plan: &RemovalPlan) -> Digest {
    #[derive(Serialize)]
    struct Evidence<'a> {
        command: &'static str,
        deletions: Canonical<'a>,
        format: &'static str,
        inputs: Canonical<'a>,
        inspection: Canonical<'a>,
        next: Next<'a>,
        previous: Option<String>,
        request: Canonical<'a>,
        targets: Canonical<'a>,
    }
    let mut deletions = Vec::new();
    let mut targets = Vec::new();
    for file in &plan.targets {
        if let Mutation::Delete { mode } = file.mutation {
            let path = root.join(&file.path);
            deletions.push(json!({"kind":"delete","mode":mode,
                "path":path.strip_prefix(root).expect("project target"),
                "resolved":relative(root,&file.resolved),"before":file.before.map(hex::encode)}));
        } else {
            targets.push(target(root, file));
        }
    }
    let mut report = plan.report();
    report
        .as_object_mut()
        .expect("removal preview")
        .swap_remove("schemaVersion");
    let mut inspection = json!({"root":root});
    inspection["result"] = report;
    inspection["snapshots"] = Value::Array(plan.snapshots(root));
    let next = plan.next(plan.previous.state.clone());
    crate::hash::json_digest(&Evidence {
        command: "remove",
        deletions: Canonical(&Value::Array(deletions)),
        format: "regpick.operation.v1",
        inputs: Canonical(&inputs(&plan.inputs, root)),
        inspection: Canonical(&inspection),
        next: Next(&next),
        previous: plan.previous.hash.map(hex::encode),
        request: Canonical(&json!(op)),
        targets: Canonical(&Value::Array(targets)),
    })
}
