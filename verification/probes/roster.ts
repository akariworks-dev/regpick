import assert from "node:assert/strict";
import { link, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { computeHash } from "../../src/core/hash.js";
import { runCli } from "./cli.js";
import { withProject } from "./project.js";

const release = JSON.stringify({ name: "card", files: [{ path: "card.ts", content: "card" }] });
const candidateId = computeHash(release);
const artifact = JSON.stringify({
  version: 4,
  candidate: {
    version: 3,
    candidateId,
    outcome: "current",
    scope: { components: 1, registries: 1 },
    components: 0,
    writes: 0,
    merges: 0,
    conflicts: 0,
    missingBases: 0,
    detached: 0,
    packages: 0,
    warnings: 0,
    doctor: { status: "ok", issues: 0, warnings: 0 },
    externalDependencies: [],
  },
  typecheck: "no_changes",
  bases: "ready",
  provenance: { version: 1, plugins: [] },
});

const first = "ci/private.json";
const second = "ci/second.json";
const paths = {
  independent: second,
  same: first,
  relative: "./other/../" + first,
  alias: "alias/private.json",
  linked: "ci/linked.json",
  roster: second,
  candidate: second,
};

// Different jobs may report identical bytes. A repeated path is still only
// one job. A repeated field must not discard evidence in either order.
const reports = {
  current: artifact,
  missing: undefined,
  wrong: artifact.replace(candidateId, "f".repeat(64)),
  failed: artifact.replace('"no_changes"', '"failed"'),
  outcome: artifact.replace('"outcome":', '"outcome":"failed","outcome":'),
  doctor: artifact.replace('"status":', '"status":"issues_found","sta\\u0074us":'),
  bases: artifact.replace('"bases":', '"bases":"not_ready","bases":'),
  types: artifact.replace('"typecheck":', '"typecheck":"failed","typecheck":'),
  reversed: artifact.replace('"no_changes"', '"no_changes","typecheck":"failed"'),
};

export const roster: Record<string, Record<string, string>> = {};
await withProject("review roster", async ({ cwd, write, read, erase }) => {
  await mkdir(join(cwd, "ci"));
  await write(first, artifact);
  await link(join(cwd, first), join(cwd, "ci/linked.json"));
  await symlink(
    join(cwd, "ci"),
    join(cwd, "alias"),
    process.platform === "win32" ? "junction" : "dir",
  );
  for (const [mode, path] of Object.entries(paths)) {
    const results: Record<string, string> = {};
    roster[mode] = results;
    const rows = JSON.stringify([
      { project: "one", owner: "Team", artifact: first },
      { project: "two", owner: "Team", artifact: path },
    ]);
    await write(
      "projects.json",
      mode === "roster"
        ? rows.replace('"artifact":', '"artifact":"absent.json","artifact":')
        : rows,
    );
    const candidate =
      mode === "candidate" ? release.replace('"files":', '"files":false,"files":') : release;
    await write("candidate.json", candidate);
    const expected = artifact.replace(candidateId, computeHash(candidate));
    await write(first, expected);
    for (const [report, bytes] of Object.entries(reports)) {
      if (mode !== "independent" && report !== "current") continue;
      const content = report === "current" ? expected : bytes;
      if (content === undefined) await erase(second);
      else await write(second, content);
      const result = await runCli(cwd, [
        "review",
        "projects.json",
        "--candidate",
        "candidate.json",
        "--check",
        "--format",
        "json",
        "--offline",
      ]);
      assert.equal(await read(first), expected);
      if (content !== undefined) assert.equal(await read(second), content);
      assert.doesNotMatch(result.stdout + result.stderr, /private\.json|second\.json/);
      if (result.exitCode === 1) {
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /ValidationError|RegistryError/);
        results[report] = "invalid";
      } else {
        const evaluation = JSON.parse(result.stdout);
        assert.equal(result.exitCode, evaluation.ok ? 0 : 2);
        assert.equal(evaluation.total, 2);
        assert.equal(evaluation.rows[0].decision, "current");
        results[report] = evaluation.rows[1].decision;
      }
    }
  }
});
