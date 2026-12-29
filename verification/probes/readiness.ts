import assert from "node:assert/strict";
import { evaluateReadiness, summarizeReadiness } from "./sdk.js";

const source = "private-registry.json";
const candidateId = "a".repeat(64);
const origin = (component: string, changed: boolean) => ({
  component,
  source,
  version: "2",
  changed,
  adapter: "candidate",
  plugins: [],
});
const change = (name: string, currentVersion: string | null, action: string, issue?: string) => ({
  name,
  source,
  currentVersion,
  availableVersion: "2",
  files: {
    created: Number(action === "create"),
    modified: Number(action === "replace" || action === "merge"),
    conflicts: Number(action === "conflict"),
    details: [{ path: name + ".ts", action, ...(issue && { mergeIssue: issue }) }],
  },
});
const passed = { status: "passed", checkedFiles: 1, diagnosticCount: 0, diagnostics: [] };
const current = {
  schemaVersion: 1,
  command: "update",
  candidateId,
  externalDependencies: [],
  status: "up_to_date",
  reason: "no_updates",
  scope: { components: 1, registries: 1 },
  provenance: [origin("card", false)],
  typecheck: { status: "no_changes" },
  components: [],
  skipped: [],
  warnings: [],
  packages: { dependencies: [], devDependencies: [] },
};
const { reason: _, ...common } = current;
const upgrade = {
  ...common,
  status: "updates_available",
  provenance: [origin("card", true)],
  components: [change("card", "1", "replace")],
  typecheck: passed,
};
const plans = {
  current,
  upgrade,
  merge: { ...upgrade, components: [change("card", "1", "merge")] },
  introduce: {
    ...upgrade,
    scope: { components: 2, registries: 1 },
    provenance: [origin("new", true), origin("card", true)],
    components: [
      change("new", null, "create"),
      {
        ...change("card", "2", "preserve"),
        registryDependencies: { current: [], planned: ["new"] },
      },
    ],
  },
  diagnostics: {
    ...current,
    typecheck: { status: "no_changes", diagnosticCount: 1, diagnostics: [{ code: 2322 }] },
  },
  overlap: { ...upgrade, components: [change("card", "1", "replace", "overlap")] },
  conflict: {
    ...upgrade,
    components: [change("card", "1", "conflict", "overlap")],
    typecheck: { status: "incomplete", reason: "conflict" },
  },
};

function installed(version: string, name = "card", path = name + ".ts") {
  return {
    name,
    source,
    version,
    files: [{ path, status: "clean" }],
    mergeBases: {
      storage: "portable",
      total: 1,
      verified: 1,
      unreadable: 0,
      files: [{ path, status: "verified", head: "matches" }],
    },
  };
}
function doctor(...components: ReturnType<typeof installed>[]) {
  const total = components.length;
  return {
    schemaVersion: 1,
    command: "doctor",
    status: "ok",
    issues: [],
    warnings: [],
    components,
    mergeBases: {
      total,
      verified: total,
      portable: total,
      committed: total,
      skipped: 0,
      ready: true,
      commit: "c".repeat(40),
      lockfile: "matches",
    },
  };
}

// Compare the local observations before the exporter removes names, versions
// and paths. Only the decision enters the model, never a project identifier.
export const readiness: Record<string, Record<string, string>> = {};
for (const [kind, preview] of Object.entries(plans)) {
  const before = ["current", "introduce", "diagnostics"].includes(kind) ? "2" : "1";
  const card = installed(before);
  const observations = {
    same: doctor(card),
    edited: doctor({ ...card, files: [{ path: "card.ts", status: "modified" }] }),
    subset: doctor(installed("1", "other"), card),
    name: doctor(installed(before, "other")),
    source: doctor({ ...card, source: "another.json" }),
    version: doctor(installed(before === "1" ? "2" : "1")),
    duplicate: doctor(card, installed(before, "card", "another.ts")),
    path: doctor(card, installed("1", "other", "card.ts")),
    missing: undefined,
    failed: {
      ...doctor(card),
      status: "issues_found",
      issues: [{ code: "missing_package", spec: "x" }],
    },
  };
  const decisions: Record<string, string> = {};
  readiness[kind] = decisions;
  for (const [observation, health] of Object.entries(observations)) {
    const summary = summarizeReadiness(preview, health);
    const report = evaluateReadiness([{ project: "one", owner: "Team", summary }], {
      candidate: candidateId,
    });
    assert.doesNotMatch(JSON.stringify([summary, report]), /private-|card|another\.ts/);
    decisions[observation] = report.rows[0].decision;
  }
}
