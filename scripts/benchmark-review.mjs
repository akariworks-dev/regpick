// Run after npm run build, or pass --installed for a paired comparison
// against the pinned 0.99.1 SDK. A positional path selects an older review.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { installedPair, median, runCount, trials } from "./benchmark-utils.mjs";

const { values, positionals } = parseArgs({
  options: {
    installed: { type: "string" },
    runs: { type: "string", default: "9" },
    size: { type: "string" },
  },
  allowPositionals: true,
});
assert.ok(positionals.length <= 1 && !(positionals.length && values.installed));
const runs = runCount(values.runs);
const sizes = values.size === undefined ? [100, 1000, 10000] : [Number(values.size)];
assert.ok(
  sizes.every((n) => Number.isSafeInteger(n) && n > 0),
  "Expected a positive --size",
);
const pair = values.installed && installedPair(values.installed);
const entry = pair
  ? createRequire(join(pair.root, "package.json")).resolve("regpick/review")
  : positionals[0];
const review = await import(entry ? pathToFileURL(resolve(entry)).href : "regpick/review");
const apis = [review];
if (pair) apis.push((await import("../verification/legacy/index.mjs")).review);
const evaluate = (api, roster) =>
  api.evaluateReadiness(
    roster,
    api === review && !positionals.length ? { candidate: candidateId } : candidateId,
  );
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");
const candidateId = digest("candidate");
const revisions = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: digest(i), revision: digest("v" + i) }));
const summary = {
  version: 4,
  bases: "ready",
  typecheck: "passed",
  candidate: {
    version: 3,
    outcome: "merge",
    candidateId,
    scope: { components: 9, registries: 2 },
    components: 1,
    writes: 1,
    merges: 1,
    conflicts: 0,
    missingBases: 0,
    detached: 0,
    packages: 0,
    warnings: 0,
    doctor: { status: "ok", issues: 0, warnings: 0 },
    externalDependencies: revisions(8),
  },
  provenance: { version: 1, plugins: revisions(4) },
};

// Check semantic equivalence, including generated Markdown, before timing.
// The old SDK can include undefined properties that disappear on the wire.
function measure(run) {
  const results = apis.map((api) => run(api));
  if (results.length === 2)
    assert.deepEqual(...results.map((value) => JSON.parse(JSON.stringify(value))));
  const samples = apis.map(() => []);
  for (const { entry: index } of trials([...apis.keys()], runs)) {
    const start = performance.now();
    const result = run(apis[index]);
    samples[index].push(performance.now() - start);
    assert.deepEqual(result, results[index]);
  }
  const metrics = samples.map((samplesMs) => ({ ms: median(samplesMs), samplesMs }));
  return { ...metrics[0], baseline: metrics[1] };
}
for (const size of sizes) {
  // Parsing stored summaries and disk IO are outside the timed interval.
  const roster = Array.from({ length: size }, (_, i) => ({
    project: "App " + i,
    owner: "Team " + (i % 20),
    profile: "Profile " + (i % 5),
    summary: structuredClone(summary),
  }));
  const report = evaluate(review, roster);
  assert.equal(report.ready, size);
  const full = measure((api) => api.renderReadinessMarkdown(evaluate(api, roster)));
  console.log(
    JSON.stringify({
      size,
      full,
      evaluate: measure((api) => evaluate(api, roster)),
      markdownBytes: Buffer.byteLength(review.renderReadinessMarkdown(report)),
      limitedBytes: Buffer.byteLength(review.renderReadinessMarkdown(report, { maxRows: 20 })),
    }),
  );
}

// Measure local evidence collection separately from aggregating CI artifacts.
// Each component has a file, a portable original and one shared source plugin.
function localEvidence(size) {
  const source = "registry.json";
  const components = [];
  const provenance = [];
  const installed = [];
  for (let i = 0; i < size; i++) {
    const name = "widget-" + i;
    const path = "src/" + name + ".ts";
    components.push({
      name,
      source,
      currentVersion: null,
      availableVersion: null,
      files: { created: 0, modified: 1, conflicts: 0, details: [{ path, action: "replace" }] },
    });
    provenance.push({
      source,
      component: name,
      version: null,
      changed: true,
      adapter: "plugin",
      plugins: [{ name: "catalog", type: "source", apiVersion: 1, version: "1" }],
    });
    installed.push({
      name,
      source,
      version: null,
      files: [{ path, status: "clean" }],
      mergeBases: {
        storage: "portable",
        total: 1,
        verified: 1,
        unreadable: 0,
        files: [{ path, status: "verified", head: "matches" }],
      },
    });
  }
  const plan = {
    schemaVersion: 1,
    command: "update",
    status: "updates_available",
    candidateId,
    components,
    provenance,
    externalDependencies: [],
    scope: { components: size, registries: 1 },
    typecheck: { status: "passed", checkedFiles: size, diagnosticCount: 0, diagnostics: [] },
    packages: { dependencies: [], devDependencies: [] },
    skipped: [],
    warnings: [],
  };
  const doctor = {
    schemaVersion: 1,
    command: "doctor",
    status: "ok",
    components: installed,
    issues: [],
    warnings: [],
    mergeBases: {
      ready: true,
      total: size,
      verified: size,
      portable: size,
      committed: size,
      skipped: 0,
      commit: "a".repeat(40),
      lockfile: "matches",
    },
  };
  return (api) => api.summarizeReadiness(plan, doctor);
}

for (const size of sizes) {
  const collect = localEvidence(size);
  const artifact = collect(review);
  assert.equal(artifact.candidate.writes, size);
  assert.equal(artifact.provenance.plugins.length, 1);
  assert.equal(evaluate(review, [{ project: "app", owner: "team", summary: artifact }]).ready, 1);
  console.log(JSON.stringify({ components: size, collect: measure(collect) }));
}
