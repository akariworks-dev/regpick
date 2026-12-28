import assert from "node:assert/strict";
import { readFileSync, mkdirSync, linkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project, hash } from "./project.mjs";

function roster(t, npmLogs = "") {
  const p = project(t);
  const release = JSON.stringify({
    name: "private-card",
    files: [{ path: "card.ts", target: "card.ts", content: "export const a = 1\n" }],
  });
  const id = hash(release);
  const summary = () => ({
    version: 4,
    bases: "ready",
    typecheck: "passed",
    provenance: { version: 1, plugins: [] },
    candidate: {
      version: 3,
      outcome: "ready",
      candidateId: id,
      components: 1,
      writes: 1,
      merges: 0,
      conflicts: 0,
      missingBases: 0,
      detached: 0,
      packages: 0,
      warnings: 0,
      scope: { components: 1, registries: 1 },
      doctor: { status: "ok", issues: 0, warnings: 0 },
      externalDependencies: [],
    },
  });
  const missing = { project: "Other", owner: "UI", artifact: "absent.json" };
  const app = { project: "Shop", owner: "Web", cwd: "../shop", registry: "catalog.json" };
  mkdirSync(join(p.cwd, "ci"));
  p.write("release.json", release);
  const review = (rows, ...flags) => {
    p.write("ci/projects.json", rows);
    const args = [
      "review",
      "ci/projects.json",
      "--candidate",
      "release.json",
      "--offline",
      ...flags,
    ];
    const js = p.run(process.execPath, bin, ...args);
    const rs = p.run(native, ...args);
    assert.equal(rs.status, js.status, rs.stdout + rs.stderr + js.stderr);
    if (flags.includes("json") && js.stdout)
      assert.deepEqual(JSON.parse(rs.stdout), JSON.parse(js.stdout));
    else assert.equal(rs.stdout, js.stdout);
    if (rs.status !== 1) assert.equal(rs.stderr + npmLogs, js.stderr);
    return rs;
  };
  return { ...p, review, summary, app, missing, release };
}

test("review compares revisions per profile and limits Markdown without hiding totals", (t) => {
  const { write, review, summary, missing } = roster(t);
  const rows = [];
  for (const [i, profile] of ["apps", "apps", "docs", "docs", "one", "two"].entries()) {
    const name = "job-" + i + ".json";
    const s = summary();
    s.provenance.plugins = [{ id: hash("plugin"), revision: hash(i === 0 ? "a" : "b") }];
    s.candidate.externalDependencies = [{ id: hash("ext"), revision: hash(i === 2 ? "v1" : "v2") }];
    s.candidate.scope = { components: 2, registries: 2 };
    if (i === 5) {
      s.candidate.candidateId = hash("wrong");
    }
    write("ci/" + name, s);
    rows.push({
      project: "App | *" + i + "\u202e!",
      owner: "<b>Zoë @team</b>",
      profile,
      artifact: name,
    });
  }
  const result = review([...rows, missing], "--format", "json", "--check");
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).blocked, 4);
  assert.equal(JSON.parse(result.stdout).ready, 1);
  review([...rows, missing]);
  review([rows[4], ...rows.slice(0, 4), missing], "--max-rows", "1", "--check");
  review([rows[4]], "--check", "--format", "json");
});

test("review rejects reused or invalid evidence without forwarding its contents", (t) => {
  const { write, cwd, review, missing, summary, app } = roster(t);
  const job = { project: "First", owner: "One", artifact: "job.json" };
  write("ci/job.json", summary());
  linkSync(join(cwd, "ci/job.json"), join(cwd, "ci/alias.json"));
  for (const artifact of ["job.json", "alias.json", "x/../job.json"]) {
    const result = review([app, job, { ...missing, artifact }], "--format", "json");
    assert.match(result.stderr, /Duplicate artifact at row 3/);
  }
  write("ci/other.json", summary());
  assert.equal(review([job, { ...missing, artifact: "other.json" }], "--check").status, 0);
  const malformed = [
    { version: 3, name: "secret-value" },
    '{"key":"x","\\u006bey":"secret-value"}',
    "{",
    null,
  ];
  for (const value of malformed) {
    write("ci/job.json", value);
    const report = review([missing, job], "--format", "json", "--check");
    assert.doesNotMatch(report.stderr + report.stdout, /secret-value|job.json|absent.json/);
  }
  for (const change of [
    (s) => (s.candidate.merges = 10),
    (s) => (s.candidate.doctor.issues = 1),
    (s) => (s.candidate.scope.components = 0),
    (s) => (s.candidate.externalDependencies = [{ id: "x", revision: null }]),
    (s) => (s.provenance.plugins = Array(2).fill({ id: hash("plug"), revision: hash("v") })),
    (s) => delete s.provenance,
    (s) => (s.candidate.candidateId = null),
    (s) => (s.candidate.warnings = 2 ** 53),
    (s) => (s.candidate.outcome = "current"),
  ]) {
    const invalid = summary();
    change(invalid);
    write("ci/job.json", invalid);
    const result = review([job], "--format", "json", "--check");
    assert.equal(JSON.parse(result.stdout).incomplete, 1);
  }
  for (const rows of [[], [job, job], [{ ...job, unknown: true }], [{ ...job, cwd: "private" }]]) {
    assert.equal(review(rows).status, 1);
  }
});

test("review checks local projects against the candidate and committed portable originals", (t) => {
  const { write, cwd, review, app, missing, release, run } = roster(t);
  mkdirSync(join(cwd, "shop"));
  write("shop/catalog.json", release);
  assert.equal(
    run(
      native,
      "add",
      "catalog.json",
      "private-card",
      "--offline",
      "--yes",
      "--portable",
      "--cwd",
      "shop",
    ).status,
    0,
  );
  const before = readFileSync(join(cwd, "shop/regpick.lock.json"));
  const check = (...rows) => JSON.parse(review(rows, "--format", "json", "--check").stdout);
  assert.equal(check(missing, app).rows[1].status, "current");
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    ["-c", "user.name=Tester", "-c", "user.email=test@example.com", "commit", "-qm", "init"],
  ]) {
    assert.equal(run("git", "-C", "shop", ...args).status, 0);
  }
  assert.equal(check(app).ok, true);
  const next = JSON.parse(release);
  next.files[0].content = "export const a = 2\n";
  write("release.json", next);
  check(app);
  write("shop/card.ts", "export const a = 3\n");
  assert.equal(check(app).rows[0].status, "conflict");
  assert.deepEqual(readFileSync(join(cwd, "shop/regpick.lock.json")), before);
  write("shop/regpick.config.json", {
    registry: { sources: { ui: "./catalog.json", alias: "catalog.json" } },
  });
  const duplicate = review(
    [
      { ...app, registry: "ui" },
      { ...app, project: "Other", registry: "alias" },
    ],
    "--format",
    "json",
  );
  assert.match(duplicate.stderr, /Duplicate checkout and registry at row 2/);
  write("release.json", { name: "other", files: [] });
  const failed = review([app], "--format", "json", "--check");
  assert.doesNotMatch(failed.stdout + failed.stderr, /catalog|private-card|card\.ts/);
});

test("review compares local plugin evidence without leaking module output", (t) => {
  // The npm CLI redirects console.log to stderr. Keep both Rust output
  // streams free of project output, even for an otherwise valid report.
  const { write, cwd, review, app, release, run } = roster(t, "PRIVATE\nPRIVATE\n");
  const rows = [];
  for (const n of ["one", "two"]) {
    mkdirSync(join(cwd, n));
    write(n + "/catalog.json", release);
    write(
      n + "/regpick.config.mjs",
      "console.log('PRIVATE');export default {plugins:[{type:'file-transform',name:'test-transform',apiVersion:1,version:'" +
        n +
        "',transform:()=>null}]};",
    );
    const add = run(
      native,
      "add",
      "catalog.json",
      "private-card",
      "--offline",
      "--yes",
      "--cwd",
      n,
    );
    assert.equal(add.status, 0, add.stderr);
    rows.push({ ...app, cwd: "../" + n, project: n });
  }
  const result = review(rows, "--format", "json", "--check");
  assert.doesNotMatch(result.stdout + result.stderr, /test-transform|PRIVATE/);
  const report = JSON.parse(result.stdout);
  assert.ok(report.rows.every((row) => row.pluginCount === 1 && row.blockers.includes("drift")));
});
