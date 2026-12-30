//! Ownership outcomes for the finite model. Keys deliberately share a
//! display name. Different logical paths can resolve to one destination.
use super::{Access, Layout, State, inspect};
use crate::hash::digest;
use crate::paths::canonical;
use indexmap::IndexSet;
use regpick_policy::{Removal, remove_file};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

fn state(owner: Option<&str>, alias: bool) -> State {
    let mut state = State::default();
    if let Some(owner) = owner {
        let path = if alias { "./button.ts" } else { "button.ts" };
        state.components.insert(
            owner.into(),
            serde_json::from_value(json!({
                "name":"button","installedAt":"",
                "files":[{"path":path,"hash":crate::hash("base")}]
            }))
            .unwrap(),
        );
    }
    state
}

fn updates(root: &Path) -> Value {
    let layout = |key, alias| {
        Layout::read(
            root,
            &state(key, alias),
            Access::Install {
                allow_outside: false,
            },
        )
        .unwrap()
    };
    let mut result = json!({});
    let owners = [
        ("none", None),
        ("first", Some("button")),
        ("second", Some("button#2")),
    ];
    for (from, previous) in owners {
        let old = layout(previous, false);
        for (to, next) in owners.into_iter().chain([("alias", previous)]) {
            let check = layout(next, to == "alias").check_transfer(&old);
            if let Err(error) = &check {
                assert!(
                    error.message.contains("already owned")
                        || error.message.contains("Multiple resource paths"),
                    "{error:?}"
                );
            }
            result[from][to] = check.is_ok().into();
        }
    }
    result
}

fn unreadable(root: &Path) -> &'static str {
    // Replace a planned regular file with a directory before hashing it.
    // The failed observation must never be treated as evidence of absence.
    let old = state(Some("button"), false);
    let path = root.join("button.ts");
    fs::write(&path, "base").unwrap();
    let layout = Layout::read(root, &old, Access::Remove).unwrap();
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    let mut targets = Vec::new();
    let outcome = inspect(
        root,
        &old.components["button"].files[0],
        &layout,
        "button",
        &IndexSet::from(["button".into()]),
        &HashSet::new(),
        &mut targets,
    );
    match outcome {
        Ok((action, _)) => action,
        Err(error) => {
            assert!(
                error.message.contains("Expected a regular file"),
                "{error:?}"
            );
            assert!(targets.is_empty());
            "refused"
        }
    }
}

pub(crate) fn observe() -> Value {
    let temp = tempfile::tempdir().unwrap();
    let root = canonical(temp.path()).unwrap();
    let updates = updates(&root);
    let clean = Some(digest("base"));
    let file = |old, remaining, selected, before, current| match remove_file(
        old, remaining, selected, before, current,
    ) {
        Removal::Delete => "delete",
        Removal::KeepUnknown => "keep_unknown",
        Removal::KeepModified => "keep_modified",
        Removal::Missing => "missing",
        Removal::Invalid => "invalid",
    };
    let mut result = crate::documents::probes::observe();
    result["updates"] = updates;
    result["file"] = json!({
        "clean": file(1,0,true,clean,clean),
        "edited": file(1,0,true,clean,Some(digest("edit"))),
        "missing": file(1,0,true,clean,None),
        "unknown": file(1,0,true,None,clean),
        "unread": unreadable(&root),
        "unowned": file(0,0,false,clean,clean),
        "wrongOwner": file(1,0,false,clean,clean),
        "retained": file(1,1,true,clean,clean),
        "transfer": file(1,1,false,clean,clean),
        "duplicate": file(2,0,true,clean,clean),
        "unaffected": file(1,1,true,clean,clean),
    });
    result
}
