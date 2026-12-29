// Run from the checkout after npm run test:reference and cargo build --locked --release.
// Only the 0.99.1 reference can report a clock-dependent conflict. The
// native fixture must always produce the same merge or the expected edit limit.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { nativeOptions, summarize, timed, trials } from "../scripts/benchmark-utils.mjs";

const { rust, commands, runs } = nativeOptions();
const root = await mkdtemp(join(tmpdir(), "regpick-merge-"));
const update = ["update", "--merge", "--no-install"];

async function scenario(label, changes, repeat, { incoming = false, exceeds = false } = {}) {
  const cwd = join(root, label);
  await mkdir(cwd);
  const options = { cwd, env: { REGPICK_CACHE_DIR: join(root, "cache") } };
  const path = join(cwd, "file.txt");
  const registry = (lines) =>
    writeFile(
      join(cwd, "lib.json"),
      JSON.stringify({
        name: "demo",
        files: [{ target: "file.txt", content: lines.join("") }],
      }),
    );
  const n = 19_999;
  const base = Array.from(
    { length: n },
    (_, i) => "line " + (repeat && i < n - 5 ? i % 23 : i) + "\n",
  );
  await registry(base);
  await execa(rust, ["add", "lib.json", "--all", "--portable", "--no-install", "--yes"], options);
  const local = [...base];
  for (let i = 0; i < changes; i++) {
    local[1 + Math.floor((i * (n - 5)) / changes)] = "local" + i + "\n";
  }
  local.unshift("first\n");
  const single = base.with(n - 2, "new\n");
  const original = (incoming ? single : local).join("");
  await writeFile(path, original);
  await registry(incoming ? local : single);
  const lock = join(cwd, "regpick.lock.json");
  const before = await readFile(lock);

  const outcomes = new Map();
  const results = new Map();
  for (const { round, entry: cli } of trials(Object.keys(commands), runs)) {
    const command = commands[cli];
    const { stdout, sample } = await timed([...command, ...update, "--dry-run", "--json"], options);
    const report = JSON.parse(stdout);
    assert.match(report.planId, /^[0-9a-f]{64}$/);
    const detail = report.components[0].files.details[0];
    const outcome = detail.mergeIssue ?? detail.action;
    if (cli !== "baseline") assert.equal(outcome, exceeds ? "too_complex" : "merge");
    else assert.ok(outcome === "merge" || outcome === "too_large");
    assert.equal(detail.action, outcome === "merge" ? "merge" : "conflict");
    if (results.has(outcome)) assert.deepEqual(report, results.get(outcome));
    else results.set(outcome, report);
    // The reference can alternate between a merge and a timeout.
    // Never combine completed work and refusals in one latency sample.
    const key = cli + "/" + outcome;
    if (!outcomes.has(key)) outcomes.set(key, { cli, outcome, samples: [] });
    outcomes.get(key).samples.push({ ...sample, round });
  }

  // Check authorization and exact merged bytes outside the timing window.
  const apply = (id) => execa(rust, [...update, "--yes", "--expect-plan", id], options);
  const proposal = results.get(exceeds ? "too_complex" : "merge");
  for (const report of results.values()) {
    if (proposal === report) continue;
    assert.notEqual(report.planId, proposal.planId);
    await assert.rejects(apply(report.planId), (e) =>
      /no longer matches --expect-plan/.test(e.stderr),
    );
  }
  assert.deepEqual(await readFile(lock), before);
  assert.equal(await readFile(path, "utf8"), original);
  if (!exceeds) {
    await apply(proposal.planId);
    assert.equal(await readFile(path, "utf8"), local.with(n - 1, "new\n").join(""));
  }
  return [...outcomes.values()].map(({ cli, outcome, samples }) => ({
    label,
    cli,
    outcome,
    planId: results.get(outcome).planId,
    ...summarize(samples),
  }));
}

try {
  const rows = [
    ...(await scenario("sparse", 8, false)),
    ...(await scenario("many", 1000, false)),
    ...(await scenario("repeated", 1000, true)),
    ...(await scenario("incoming", 1000, false, { incoming: true })),
    // One insertion plus 1,024 replacements crosses the 2,048 edit cap by one.
    ...(await scenario("edit-limit", 1024, false, { exceeds: true })),
  ];
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
