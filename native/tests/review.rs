//! Public report contracts and profile membership. A v4 summary is
//! sufficient for a readiness decision but carries no write authority.
use regpick_core::review::{
    CandidateSummary, DoctorStatus, Outcome, PluginComparison, ProjectSummary, ReadinessBlocker,
    ReadinessEvaluation, ReadinessPolicy, ReadinessSummary, ReleasePolicy, ReleaseReport,
    ReviewProject, RevisionApproval, RevisionFinding, UpdateSummary, compare_plugin_versions,
    evaluate_readiness, evaluate_release, summarize_candidate, summarize_project,
    summarize_readiness, summarize_update,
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

fn row(name: &str, profile: &str, artifact: Value) -> ReviewProject {
    ReviewProject {
        profile: Some(profile.into()),
        ..ReviewProject::new(name, "@owner|<html>\n", artifact)
    }
}

fn readiness(summary: Value) -> Value {
    json!({"version":4,"candidate":summary,"typecheck":"no_changes","bases":"ready","provenance":{"version":1,"plugins":[]}})
}

#[test]
fn each_summary_exports_only_the_evidence_of_its_version() {
    let update = json!({
        "schemaVersion":1, "command":"update", "status":"up_to_date", "reason":"no_updates",
        "candidateId":digest(1), "scope":{"components":1,"registries":1},
        "externalDependencies":[], "components":[], "skipped":[], "warnings":[],
        "packages":{"dependencies":[], "devDependencies":[]}
    });
    let doctor = json!({
        "schemaVersion":1,"command":"doctor","status":"ok","issues":[],"warnings":[],
        "components":[{"name":"private","version":null,"source":"private",
            "files":[{"path":"private","status":"modified"}]}]
    });
    let first: UpdateSummary = summarize_update(&update);
    let second: ProjectSummary = summarize_project(&update, &doctor);
    let third: CandidateSummary = summarize_candidate(&update, &doctor);
    let fourth: ReadinessSummary = summarize_readiness(&update, &doctor);
    assert_eq!(
        [first.version, second.version, third.version, fourth.version],
        [1, 2, 3, 4]
    );
    assert_eq!(first.outcome, Outcome::Current);
    assert_eq!(second.doctor.status, DoctorStatus::Ok);
    assert_eq!(third.candidate_id, Some(digest(1)));
    assert!(json!(first).get("doctor").is_none());
    assert!(json!(first).get("scope").is_none());
    assert!(json!(second).get("externalDependencies").is_none());
    assert_eq!(json!(third)["externalDependencies"], json!([]));
    assert_eq!(json!(fourth)["candidate"], json!(third));
    assert!(!json!(fourth).to_string().contains("private"));
    let comparison: PluginComparison =
        compare_plugin_versions(vec![json!({"version":1,"plugins":[]}), json!([1, []])]);
    assert!(!comparison.ok);
    assert_eq!(comparison.incomplete, [1]);
}

#[test]
fn approval_binds_roster_profile_and_each_exact_revision() {
    let policy = json!({"candidateId":digest(1),"projects":[{"project":"app","profile":"main",
        "entries":[{"id":digest(2),"revision":digest(3)}]}]});
    let mut retained = summary(3);
    retained["scope"] = json!({"components":1,"registries":1});
    retained["externalDependencies"][0]["revision"] = Value::Null;
    let mut missing = retained.clone();
    missing["externalDependencies"] = json!([]);
    for (profile, artifact, finding) in [
        ("main", summary(3), None),
        (
            "main",
            summary(4),
            Some(RevisionFinding::Changed { id: digest(2) }),
        ),
        (
            "main",
            retained,
            Some(RevisionFinding::Retained { id: digest(2) }),
        ),
        (
            "main",
            missing,
            Some(RevisionFinding::Missing { id: digest(2) }),
        ),
        ("other", summary(3), Some(RevisionFinding::WrongProfile)),
    ] {
        let project = |v| row("app", profile, v);
        let approval = || Some(RevisionApproval::parse(policy.clone()).unwrap());
        let release = evaluate_release(
            vec![project(artifact.clone())],
            ReleasePolicy {
                approval: approval(),
                ..ReleasePolicy::default()
            },
        )
        .unwrap();
        let readiness = evaluate_readiness(
            vec![project(readiness(artifact))],
            ReadinessPolicy {
                candidate: digest(1),
                approval: approval(),
            },
        )
        .unwrap();
        assert_eq!(release.ok, finding.is_none());
        assert_eq!(readiness.ok, finding.is_none());
        assert_eq!(
            release.rows[0].approval.as_ref().unwrap().first(),
            finding.as_ref()
        );
        assert_eq!(
            readiness.rows[0]
                .blockers
                .contains(&ReadinessBlocker::Approval),
            finding.is_some()
        );
        release.markdown().unwrap();
        readiness.markdown(None).unwrap();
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
    let report = evaluate_release(rows, ReleasePolicy::default()).unwrap();
    assert_eq!(report.passed, 1);
    assert_eq!(
        json!(report.external),
        json!({"different":1,"shared":1,"retained":0})
    );
    assert_eq!(report.different_external_ids, Some(vec![digest(2)]));
    let markdown = report.markdown().unwrap();
    // The full digests collide in their first 12 characters.
    for n in 2..=4 {
        assert!(markdown.contains(&digest(n)));
    }
    assert!(!markdown.contains("<html>"));
}

#[test]
fn the_renderer_cannot_be_tricked_into_echoing_malformed_digests() {
    let project = row("consumer", "a", summary(3));
    let mut report = evaluate_release(vec![project], ReleasePolicy::default()).unwrap();
    report.candidate = Some("secret".into());
    assert!(report.markdown().is_err());
    let mut report = evaluate_readiness(vec![], ReadinessPolicy::new(digest(4))).unwrap();
    report.candidate = "secret".into();
    assert!(report.markdown(None).is_err());
}

#[test]
fn saved_reports_and_roster_entries_require_named_fields() {
    let release = evaluate_release(vec![], ReleasePolicy::default()).unwrap();
    let readiness = evaluate_readiness(vec![], ReadinessPolicy::new(digest(1))).unwrap();
    let mut previous = json!(release);
    previous["requireDoctor"] = json!(true);
    assert!(serde_json::from_value::<ReleaseReport>(previous).is_err());
    assert!(
        serde_json::from_value::<ReleaseReport>(json!([
            false,
            null,
            [],
            0,
            0,
            0,
            0,
            0,
            null,
            null
        ]))
        .is_err()
    );
    assert!(
        serde_json::from_value::<ReadinessEvaluation>(json!([false, digest(1), 0, 0, 0, 0, 0, []]))
            .is_err()
    );
    assert!(serde_json::from_value::<ReviewProject>(json!(["app", "team"])).is_err());
    assert!(
        serde_json::from_value::<ReviewProject>(json!({
            "project":"app", "owner":"team", "profiel":"canary"
        }))
        .is_err()
    );
    let released: ReleaseReport = serde_json::from_value(json!(release)).unwrap();
    assert_eq!(released.markdown().unwrap(), release.markdown().unwrap());
    let restored: ReadinessEvaluation = serde_json::from_value(json!(readiness)).unwrap();
    assert_eq!(
        restored.markdown(None).unwrap(),
        readiness.markdown(None).unwrap()
    );
}

#[test]
fn positional_arrays_and_object_tags_are_not_named_json_evidence() {
    let input = summary(3);
    for (field, invalid) in [
        ("doctor", json!(["ok", 0, 0])),
        (
            "doctor",
            json!({"status":{"ok":null},"issues":0,"warnings":0}),
        ),
        ("scope", json!([2, 2])),
        ("outcome", json!({"current":null})),
        ("externalDependencies", json!([[digest(2), digest(3)]])),
    ] {
        let mut malformed = input.clone();
        malformed[field] = invalid;
        let report = evaluate_release(
            vec![row("web", "main", malformed.clone())],
            ReleasePolicy::default(),
        )
        .unwrap();
        assert!(!report.ok, "{field}");
        let report = evaluate_readiness(
            vec![row("web", "main", readiness(malformed))],
            ReadinessPolicy::new(digest(1)),
        )
        .unwrap();
        assert_eq!(report.incomplete, 1, "{field}");
    }
    let valid = readiness(input);
    for invalid in [
        json!([
            4,
            valid["candidate"],
            "ready",
            "no_changes",
            valid["provenance"]
        ]),
        json!({"provenance":[1,[]]}),
        json!({"provenance":{"version":1,"plugins":[[digest(1),digest(2)]]}}),
        json!({"bases":{"ready":null}}),
        json!({"typecheck":{"no_changes":null}}),
    ] {
        let mut raw = valid.clone();
        if invalid.is_array() {
            raw = invalid;
        } else {
            raw.as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
        }
        let report = evaluate_readiness(
            vec![row("web", "main", raw)],
            ReadinessPolicy::new(digest(1)),
        )
        .unwrap();
        assert_eq!(report.incomplete, 1);
    }
    for invalid in [
        json!([digest(1), []]),
        json!({"candidateId":digest(1),"projects":[["web","main",[]]]}),
        json!({"candidateId":digest(1),"projects":[{"project":"web","entries":[[digest(2),digest(3)]]}]}),
    ] {
        assert!(RevisionApproval::parse(invalid).is_err());
    }
}
