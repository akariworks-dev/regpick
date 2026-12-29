// Wire shapes only. Rust evaluates the evidence and checks report consistency.
import { Schema as S } from "effect";
import { origin } from "./preview.js";
import { count, sha256, text } from "./resultFields.js";

const outcome = S.Literals([
  "current",
  "ready",
  "merge",
  "conflict",
  "missing_base",
  "dependency_conflict",
  "untracked",
  "failed",
  "not_checked",
  "wrong_candidate",
]);
const counts = {
  components: count,
  writes: count,
  merges: count,
  conflicts: count,
  missingBases: count,
  detached: count,
  packages: count,
  warnings: count,
};
const doctor = S.Literals(["ok", "issues_found", "untracked", "not_checked", "failed"]);
const health = S.Struct({ status: doctor, issues: count, warnings: count });
const scope = S.optionalKey(S.Struct({ components: count, registries: count }));
const revision = S.Struct({ id: sha256, revision: S.NullOr(sha256) });
const provenance = S.Struct({
  version: S.Literal(1),
  plugins: S.Array(S.Struct({ id: sha256, revision: sha256 })),
});
const summary = { outcome, candidateId: S.NullOr(sha256), ...counts };
const project = { ...summary, doctor: health, scope };
const candidate = S.Struct({
  version: S.Literal(3),
  ...project,
  externalDependencies: S.Array(revision),
});
const checks = {
  bases: S.Literals(["ready", "not_ready", "not_checked"]),
  typecheck: S.Literals(["passed", "failed", "incomplete", "no_changes", "not_checked"]),
};

const finding = S.Union([
  S.Struct({ code: S.Literals(["missing_approval", "wrong_profile", "not_checked"]) }),
  S.Struct({ code: S.Literals(["changed", "missing", "unexpected", "retained"]), id: sha256 }),
]);
const row = {
  project: text,
  owner: text,
  profile: S.optionalKey(text),
  status: outcome,
  counts: S.Struct(counts),
};
const release = S.Struct({
  ...row,
  reviewed: S.Boolean,
  legacy: S.Boolean,
  health: S.optionalKey(health),
  scope,
  ok: S.Boolean,
  approval: S.optionalKey(S.mutable(S.Array(finding))),
  external: S.optionalKey(S.Struct({ count, problems: S.mutable(S.Array(revision)) })),
});
const ids = S.mutable(S.Array(sha256));
const blocker = S.Literals([
  "candidate",
  "doctor",
  "bases",
  "types",
  "plugins",
  "drift",
  "conflict",
  "missing_base",
  "dependencies",
  "external",
  "approval",
  "failed",
]);
const readiness = S.Struct({
  ...row,
  ...checks,
  doctor,
  decision: S.Literals(["current", "ready", "blocked", "incomplete"]),
  blockers: S.mutable(S.Array(blocker)),
  differentPluginIds: ids,
  pluginCount: S.NullOr(count),
});
const totals = { ok: S.Boolean, total: count, current: count };
const assessment = {
  ...totals,
  assessed: count,
  passedDoctor: count,
  external: S.optionalKey(S.Struct({ shared: count, different: count, retained: count })),
  differentExternalIds: S.optionalKey(ids),
};
export const reviewOutputs = {
  summarizeUpdate: S.Struct({ version: S.Literal(1), ...summary }),
  summarizeProject: S.Struct({ version: S.Literal(2), ...project }),
  summarizeCandidate: candidate,
  summarizeReadiness: S.Struct({
    version: S.Literal(4),
    candidate,
    ...checks,
    provenance: S.NullOr(provenance),
  }),
  reviewProvenance: S.NullOr(S.Array(origin)),
  summarizeProvenance: S.NullOr(provenance),
  pluginId: sha256,
  comparePluginVersions: S.Struct({
    ok: S.Boolean,
    incomplete: S.mutable(S.Array(count)),
    differentPluginIds: ids,
  }),
  evaluateRelease: S.Struct({
    ...assessment,
    candidate: S.optionalKey(sha256),
    requireDoctor: S.Literal(true),
    passed: count,
    rows: S.mutable(S.Array(release)),
  }),
  evaluateReadiness: S.Struct({
    ...totals,
    candidate: sha256,
    ready: count,
    blocked: count,
    incomplete: count,
    rows: S.mutable(S.Array(readiness)),
  }),
  renderMarkdown: text,
  renderReadinessMarkdown: text,
  reviewTable: S.Struct({ ...assessment, markdown: text }),
};
