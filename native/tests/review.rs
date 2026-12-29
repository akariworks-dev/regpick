//! Public report contracts and profile membership. A v4 summary is
//! sufficient for a readiness decision but carries no write authority.
use regpick_core::review::{
    evaluate_readiness, evaluate_release, render_markdown, render_readiness_markdown,
};
use serde_json::{Value, json};

fn digest(n: u32) -> String {
    format!("{n:064x}")
}

fn summary(revision: u32) -> Value {
    json!({
        "version":3,"outcome":"current","candidateId":digest(1),
        "components":0,"writes":0,"merges":0,"conflicts":0,"missingBases":0,
        "detached":0,"packages":0,"warnings":0,
        "scope":{"components":2,"registries":2},
        "doctor":{"status":"ok","issues":0,"warnings":0},
        "externalDependencies":[{"id":digest(2),"revision":digest(revision)}]
    })
}

fn row(name: &str, profile: &str, artifact: Value) -> Value {
    json!({"project":name,"profile":profile,"owner":"@owner|<html>\n","summary":artifact})
}

fn readiness(summary: Value) -> Value {
    json!({"version":4,"candidate":summary,"typecheck":"no_changes","bases":"ready","provenance":{"version":1,"plugins":[]}})
}

#[test]
fn approval_binds_roster_profile_and_each_exact_revision() {
    let policy = json!({"approval":{"candidateId":digest(1),"projects":[{"project":"app","profile":"main",
        "entries":[{"id":digest(2),"revision":digest(3)}]}]}});
    let mut retained = summary(3);
    retained["scope"] = json!({"components":1,"registries":1});
    retained["externalDependencies"][0]["revision"] = Value::Null;
    let mut missing = retained.clone();
    missing["externalDependencies"] = json!([]);
    for (profile, artifact, finding) in [
        ("main", summary(3), None),
        ("main", summary(4), Some("changed")),
        ("main", retained, Some("retained")),
        ("main", missing, Some("missing")),
        ("other", summary(3), Some("wrong_profile")),
    ] {
        let project = |v| row("app", profile, v);
        let release =
            evaluate_release(vec![project(artifact.clone())], None, policy.clone()).unwrap();
        let readiness = evaluate_readiness(
            vec![project(readiness(artifact))],
            digest(1),
            policy.clone(),
        )
        .unwrap();
        assert_eq!(release["ok"], finding.is_none());
        assert_eq!(readiness["ok"], finding.is_none());
        assert_eq!(release["rows"][0]["approval"][0]["code"].as_str(), finding);
        if finding.is_some() {
            assert!(
                readiness["rows"][0]["blockers"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("approval"))
            );
        }
    }
}

#[test]
fn conflicting_revisions_remain_visible_after_later_agreement_only_in_their_profile() {
    let rows = vec![
        row("a", "same", summary(3)),
        row("b", "same", summary(4)),
        row("c", "same", summary(3)),
        row("d", "other", summary(3)),
    ];
    let report = evaluate_release(rows, None, json!({})).unwrap();
    assert_eq!(report["passed"], 1);
    assert_eq!(
        report["external"],
        json!({"different":1,"shared":1,"retained":0})
    );
    assert_eq!(report["differentExternalIds"], json!([digest(2)]));
    let markdown = render_markdown(report).unwrap();
    // The full digests collide in their first 12 characters.
    for n in 2..=4 {
        assert!(markdown.contains(&digest(n)));
    }
    assert!(!markdown.contains("<html>"));
}

#[test]
fn the_renderer_cannot_be_tricked_into_echoing_malformed_digests() {
    let project = row("consumer", "a", summary(3));
    let mut report = evaluate_release(vec![project], None, json!({})).unwrap();
    report["candidate"] = "secret".into();
    assert!(render_markdown(report).is_err());
    let mut report = evaluate_readiness(vec![], digest(4), json!({})).unwrap();
    report["candidate"] = "secret".into();
    assert!(render_readiness_markdown(report, json!({})).is_err());
}
