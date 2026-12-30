// Compare reviewed updates using the published reference and one installed
// native build. No project input or external package command is accepted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { referenceBin } from "../verification/legacy/cli.ts";
import { installedPair, median, runCount, timed, trials } from "./benchmark-utils.mjs";

const { values } = parseArgs({
  options: {
    installed: { type: "string" },
    runs: { type: "string" },
    size: { type: "string", default: "100" },
    decisions: { type: "string", default: "0" },
  },
});
const runs = runCount(values.runs);
const size = Number(values.size);
const decisions = Number(values.decisions);
assert.ok(Number.isSafeInteger(size) && size > 0, "Expected a positive --size");
assert.ok(
  Number.isSafeInteger(decisions) && decisions >= 0 && decisions <= size,
  "Expected --decisions from zero to --size",
);
const pair = installedPair(values.installed ?? process.cwd());
const legacy = referenceBin();
const entries = [
  { name: "sdk", root: pair.root },
  { name: "sdk-0.99.1", root: dirname(dirname(legacy)) },
];
// The CLI can check an ID, but only the SDK can replay the full set of
// answers. Every writer still needs explicit consent.
if (!decisions)
  entries.push(
    { name: "native", argv: [pair.rust] },
    { name: "launcher", argv: [process.execPath, pair.launcher] },
    { name: "cli-0.99.1", argv: [process.execPath, legacy] },
  );

const source = "registry.json";
const lockfile = "regpick.lock.json";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const files = Array.from({ length: size }, (_, i) => ({
  target: "asset-" + i + ".txt",
  content: "after " + i + "\n",
}));
const before = (i) => "before " + i + "\n";
const local = (i) => (i < decisions ? "edited " + i + "\n" : before(i));
const registry = JSON.stringify({ name: "asset", files });
const lock = JSON.stringify({
  lockfileVersion: 5,
  components: {
    asset: {
      name: "asset",
      source,
      installedAt: "before",
      files: files.map(({ target }, i) => ({ path: target, hash: hash(before(i)) })),
    },
  },
});
const temp = mkdtempSync(join(tmpdir(), "regpick-project-"));
const cwd = join(temp, "project");
const read = (file) => readFileSync(join(cwd, file), "utf8");
const write = (file, data) => writeFileSync(join(cwd, file), data);
let committed;
function reset() {
  rmSync(cwd, { recursive: true, force: true });
  mkdirSync(cwd);
  write(source, registry);
  write(lockfile, lock);
  files.forEach(({ target }, i) => write(target, local(i)));
}
function checkFiles(applied) {
  assert.equal(read(source), registry);
  assert.equal(readdirSync(cwd).length, size + 2);
  if (!applied) assert.equal(read(lockfile), lock);
  files.forEach(({ target, content }, i) =>
    assert.equal(read(target), applied ? content : local(i), target),
  );
  if (applied) {
    const saved = JSON.parse(read(lockfile));
    assert.equal(saved.lockfileVersion, 5);
    const tracked = saved.components.asset.files;
    assert.equal(tracked.length, size);
    const digests = new Map(tracked.map((file) => [file.path, file.hash]));
    for (const { target, content } of files)
      assert.equal(digests.get(target), hash(content), target);
    // The sample projects have different publication times.
    assert.ok(Number.isFinite(Date.parse(saved.components.asset.installedAt)));
    delete saved.components.asset.installedAt;
    if (committed) assert.deepEqual(saved, committed);
    else committed = saved;
  }
}

async function client(root) {
  const from = createRequire(join(root, "package.json"));
  const load = (spec) => import(pathToFileURL(from.resolve(spec)).href);
  const { openProject } = await load("regpick");
  const { openWriter } = await load("regpick/write");
  const options = { cwd, offline: true };
  return { reader: openProject(options), writer: openWriter(options) };
}

let reference, receipt, preview, draft;
function compare(view) {
  assert.equal(view.status, "updates_available");
  assert.deepEqual(view.packages, { dependencies: [], devDependencies: [] });
  assert.match(view.planId, /^[0-9a-f]{64}$/);
  if (preview) assert.deepEqual(view, preview);
  else preview = view;
  checkFiles(false);
}
async function sdk(entry) {
  const sample = {};
  if (!entry.client) {
    const start = performance.now();
    entry.client = await client(entry.root);
    sample.importMs = performance.now() - start;
  }
  const { reader, writer } = entry.client;
  const start = performance.now();
  let plan = await reader.plan({ kind: "update" });
  sample.planMs = performance.now() - start;
  if (decisions) {
    assert.equal(plan.status, "needs_decision");
    assert.equal(plan.questions.length, decisions);
    if (draft) assert.deepEqual(plan, draft);
    else draft = plan;
    checkFiles(false);
    const ids = plan.questions.map((q) => q.id);
    const selection = [{ ids, choice: "registry" }];
    const review = performance.now();
    plan = await reader.resolve(plan, selection);
    sample.resolveMs = performance.now() - review;
    assert.equal(plan.status, "ready");
    assert.deepEqual(
      plan.ref.answers,
      ids.map((id) => ({ id, choice: "registry" })),
    );
  }
  assert.equal(plan.status, "ready");
  assert.deepEqual(plan.execution, { kind: "none", commands: [] });
  assert.equal(plan.ref.answers.length, decisions);
  assert.equal(plan.ref.planId, plan.view.planId);
  if (reference) assert.deepEqual(plan.ref, reference);
  else reference = plan.ref;
  compare(plan.view);
  const commit = performance.now();
  const result = await writer.apply(plan.ref, { project: true, packages: "deny" });
  sample.applyMs = performance.now() - commit;
  assert.deepEqual(result, { status: "applied", planId: plan.ref.planId, packages: "none" });
  receipt = result;
  return sample;
}

async function cli({ argv }) {
  const cmd = [...argv, "update", "--offline"];
  const plan = await timed([...cmd, "--check", "--json"], { cwd }, 1);
  const result = JSON.parse(plan.stdout);
  compare(result);
  // --no-install changes the reviewed policy. The fixture has no packages
  // and both calls use the same offline options as the SDK.
  const apply = await timed([...cmd, "--yes", "--expect-plan", result.planId], {
    cwd,
  });
  return { planMs: plan.sample.ms, applyMs: apply.sample.ms };
}

try {
  for (const entry of entries) entry.samples = [];
  for (const { round, entry } of trials(entries, runs + 1)) {
    process.env.REGPICK_CACHE_DIR = join(temp, entry.name);
    reset();
    const sample = entry.root ? await sdk(entry) : await cli(entry);
    checkFiles(true);
    if (round === 0) entry.first = sample;
    else entry.samples.push(sample);
  }
  const rows = entries.map(({ name, first, samples }) => ({
    name,
    first,
    samples,
    planMs: median(samples.map((s) => s.planMs)),
    ...(decisions && { resolveMs: median(samples.map((s) => s.resolveMs)) }),
    applyMs: median(samples.map((s) => s.applyMs)),
  }));
  console.log(
    JSON.stringify({
      version: pair.version,
      size,
      decisions,
      runs,
      draftId: draft?.draftId,
      reference,
      receipt,
      rows,
    }),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
