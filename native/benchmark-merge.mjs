// Run from the checkout after npm run test:reference and cargo build --locked --release.
// Only the 0.99.1 reference can report a clock-dependent conflict. The
// native fixture must merge on every run with the same full proposal.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { referenceBin } from "../verification/legacy/cli.ts";

const legacy = referenceBin();
const rust = resolve(process.argv[2] ?? "target/release/regpick");
const npm = [process.execPath, legacy];
const root = await mkdtemp(join(tmpdir(), "regpick-merge-"));
const update = ["update", "--merge", "--no-install"];

function median(values) {
  return +values.toSorted((a, b) => a - b)[1].toFixed(2);
}

async function scenario(label, changes, repeat) {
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
  await writeFile(path, local.join(""));
  await registry(base.with(n - 2, "new\n"));

  const rows = new Map();
  const results = new Map();
  for (let round = 0; round < 3; round++) {
    for (const cli of round % 2 ? ["rust", "npm"] : ["npm", "rust"]) {
      const command = cli === "rust" ? [rust] : npm;
      const start = performance.now();
      const { stdout, stderr } = await execa(
        process.env.REGPICK_TIME_BIN ?? "/usr/bin/time",
        ["-q", "-f", "RSS=%M", ...command, ...update, "--dry-run", "--json"],
        options,
      );
      const ms = performance.now() - start;
      const report = JSON.parse(stdout);
      const peak = Number(stderr.match(/^RSS=(\d+)$/m)?.[1]) / 1024;
      assert.ok(peak > 0);
      assert.match(report.planId, /^[0-9a-f]{64}$/);
      const detail = report.components[0].files.details[0];
      if (cli === "rust") assert.equal(detail.action, "merge");
      if (detail.action !== "merge") {
        assert.equal(detail.action, "conflict");
        assert.equal(detail.mergeIssue, "too_large");
      }
      const outcome = detail.mergeIssue ?? detail.action;
      if (results.has(outcome)) assert.deepEqual(report, results.get(outcome));
      results.set(outcome, report);
      if (!rows.has(cli)) rows.set(cli, { ms: [], peak: [], outcomes: [] });
      const row = rows.get(cli);
      row.ms.push(ms);
      row.peak.push(peak);
      row.outcomes.push(outcome);
    }
  }

  // Check authorization and exact merged bytes outside the timing window.
  const apply = (id) => execa(rust, [...update, "--yes", "--expect-plan", id], options);
  const proposal = results.get("merge");
  assert.ok(proposal, "Missing completed merge");
  if (results.has("too_large")) {
    const blocked = results.get("too_large");
    assert.notEqual(blocked.planId, proposal.planId);
    const lock = join(cwd, "regpick.lock.json");
    const before = await readFile(lock);
    await assert.rejects(apply(blocked.planId), (e) =>
      /no longer matches --expect-plan/.test(e.stderr),
    );
    assert.deepEqual(await readFile(lock), before);
    assert.equal(await readFile(path, "utf8"), local.join(""));
  }
  await apply(proposal.planId);
  assert.equal(await readFile(path, "utf8"), local.with(n - 1, "new\n").join(""));
  return [...rows].map(([cli, row]) => ({
    label,
    cli,
    ms: median(row.ms),
    peakMiB: median(row.peak),
    outcomes: row.outcomes,
  }));
}

try {
  const rows = [
    ...(await scenario("sparse", 8, false)),
    ...(await scenario("many", 1000, false)),
    ...(await scenario("repeated", 1000, true)),
  ];
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
