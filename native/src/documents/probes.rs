//! Observe actual grouping, syntax and policy for the ownership model.
use super::{Decision, Editor, Resolution, Scope, css, index, json};
use crate::state::State;
use regpick_policy::MemberAction;
use serde_json::{Value, json};

fn claims(count: usize, value: u8, managed: bool) -> State {
    let mut state = State::default();
    for &name in &["a", "b"][..count] {
        let record = json!({
            "name":name, "files":[], "installedAt":"",
            "cssVariables":[{"path":"ui.css","selector":":root","name":"--gap",
                "value":format!("{value}px"),"managed":managed}],
            "jsonProperties":[{"path":"ui.json","pointer":"/gap","value":value,"managed":managed}],
        });
        state
            .components
            .insert(name.into(), serde_json::from_value(record).unwrap());
    }
    state
}

const CONTENTS: [(&str, &str, &str); 4] = [
    ("clean", ":root { --gap: 8px; }", r#"{"gap":8}"#),
    ("edited", ":root { --gap: 9px; }", r#"{"gap":9}"#),
    ("formatted", ":root { --gap:8px; }", r#"{"gap":8.0}"#),
    ("missing", ":root { --local: 1; }", "{}"),
];

pub(crate) fn observe() -> Value {
    let mut out = json!({});
    for (policy, managed) in [("managed", true), ("unmanaged", false)] {
        for (operation, before, after, value) in [
            ("shared", 2, 1, 8),
            ("last", 1, 0, 8),
            ("resolveOne", 1, 1, 10),
            ("resolveBoth", 2, 2, 10),
        ] {
            let old = claims(before, 8, managed);
            let next = claims(after, value, managed);
            let groups = index::groups(&old, &next, Scope::Inspect).unwrap();
            assert_eq!(groups.len(), 2);
            for (path, members) in groups {
                let (key, member) = members.into_iter().next().unwrap();
                assert_eq!(member.owners(), &["a", "b"][..after]);
                let kind = if path.ends_with(".css") {
                    "css"
                } else {
                    "json"
                };
                for (evidence, stylesheet, data) in CONTENTS {
                    let mut editor = if kind == "css" {
                        Editor::Css(css::Editor::parse(path, stylesheet).unwrap())
                    } else {
                        Editor::Json(json::Editor::parse(path, data).unwrap())
                    };
                    let question = Decision {
                        path,
                        key,
                        member: &member,
                        local: editor.lookup(key).unwrap(),
                    };
                    let decision = question.automatic();
                    let row = &mut out[kind][policy][operation][evidence];
                    if before != after {
                        assert!(!matches!(
                            decision.action,
                            MemberAction::Create | MemberAction::Replace
                        ));
                        *row = json!({"action":question.report(decision.action)["action"], "managed":decision.managed});
                    } else if evidence != "clean" {
                        assert_eq!(decision.action, MemberAction::Conflict);
                        let local = question.resolve(Resolution::Local);
                        let registry = question.resolve(Resolution::Registry);
                        assert_eq!(local.action, MemberAction::KeepModified);
                        assert_eq!(
                            registry.action,
                            if evidence == "missing" {
                                MemberAction::Create
                            } else {
                                MemberAction::Replace
                            }
                        );
                        *row = json!({"local":local.managed, "registry":registry.managed});
                    }
                }
            }
        }
    }
    out
}
