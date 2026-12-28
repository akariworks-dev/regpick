//! A draft identifies the original proposal before file choices or
//! dependency pruning. It never contains an executable operation.
use super::super::approval::{self, Canonical};
use super::super::request::{Kind, Request};
use super::super::session::Session;
use super::contract::Operation;
use crate::documents::Question;
use crate::hash;
use serde_json::{Value, json};

pub(super) struct Draft(Value);

impl Draft {
    pub fn capture(operation: &Operation, request: &Request<'_>, session: &Session) -> Self {
        let mut options = json!(operation);
        let object = options.as_object_mut().expect("project request");
        object.swap_remove("kind");
        object.swap_remove("reviewDocuments");
        options["cwd"] = json!(request.args.root);
        options["offline"] = request.args.has("offline").into();
        options["components"] = json!(request.names);
        options["exclude"] = json!(request.exclude);
        options["saveBase"] = request.save_base.into();
        let candidates = session.changes.iter().map(|change|{
            let files = change.files.iter().map(|file| json!([
                file.path, {"resolved":file.resolved,"hash":file.before.map(hex::encode)},
                hex::encode(file.incoming),file.action(),file.issue.map(|i|i.name())
            ])).collect::<Vec<_>>();
            let mut row=json!({"source":change.source,"record":change.record,"detached":change.detached});
            row["files"]=Value::Array(files);
            row
        }).collect();
        let format = if request.kind == Kind::Add {
            "regpick.add.draft.v1"
        } else {
            "regpick.draft.v1"
        };
        let mut evidence = json!({"format":format,"reviewDocuments":operation.review_documents(),
            "previous":session.previous.hash.map(hex::encode),"members":[]});
        evidence["options"] = options;
        evidence["inputs"] = approval::draft_inputs(session);
        evidence["candidates"] = Value::Array(candidates);
        Self(evidence)
    }

    pub fn id(&mut self, session: &Session, documents: &[&Question]) -> String {
        self.0["members"] = Value::Array(documents.iter().map(|q| q.id.clone().into()).collect());
        self.0["answers"] = json!(session.decisions);
        hash::json(&Canonical(&self.0))
    }

    pub fn response(
        mut self,
        operation: &Operation,
        session: &Session,
        questions: Vec<Value>,
        documents: &[&Question],
    ) -> Value {
        let mut draft = json!({"status":"needs_decision","draftId":self.id(session,documents),
            "replay":{"version":1,"request":operation,"answers":session.decisions}});
        if !documents.is_empty() {
            draft["documents"] = json!(documents);
        }
        draft["questions"] = Value::Array(questions);
        draft
    }
}
