// Compare the private package bindings to the npm SDK. The staged
// executable is the real Cargo binary. Removing it must fail closed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import * as npm from "../../dist/config.mjs";
import { openWriter as npmWriter } from "../../dist/write.mjs";
import { buildSdk } from "../sdk/build.mjs";
import { native, project, fixtureServer } from "./parity/project.mjs";

const stage = await mkdtemp(join(tmpdir(), "regpick-sdk-"));
const executable = join(stage, "bin", process.platform === "win32" ? "regpick.exe" : "regpick");
let sdk;
before(async () => {
  await mkdir(join(stage, "bin"));
  await symlink(native, executable);
  await buildSdk(stage);
  sdk = await import(pathToFileURL(join(stage, "dist/sdk/config.mjs")).href);
});
after(() => rm(stage, { force: true, recursive: true, maxRetries: 3 }));

test("the private SDK preserves literal flags and commas and captures inputs before yielding", async (t) => {
  const { cwd, write } = project(t);
  const registry = "lib.json";
  const names = ["--yes", "label,part"];
  write(
    registry,
    names.map((name, i) => ({ name, files: [{ target: i + ".ts", content: "x\n" }] })),
  );
  const client = sdk.createRegpick({ cwd, offline: true });
  const reference = npm.createRegpick({ cwd, offline: true });
  const input = { registry, components: [...names] };
  const a = client.plan(input);
  const b = reference.plan(input);
  input.components.length = 0;
  input.overwrite = true;
  const actual = await a;
  assert.deepEqual(actual, await b);
  assert.equal(actual.command, "add", JSON.stringify(actual));
  assert.deepEqual(
    actual.components.map((c) => c.name),
    names,
  );
  assert.deepEqual(await readdir(cwd), [registry]);
  const invalid = await client.plan({ registry, components: ["--yes"], yes: true });
  assert.equal(invalid.error.code, "ValidationError");
  const missing = executable + ".missing";
  await rename(executable, missing);
  try {
    assert.equal((await client.status()).status, "error");
    assert.equal((await reference.status()).status, "ok");
  } finally {
    await rename(missing, executable);
  }
});

test("data on the reader pipe cannot request a mutation", async (t) => {
  const { cwd, write } = project(t);
  write("lib.json", [{ name: "a", files: [{ target: "a.ts", content: "a" }] }]);
  for (const request of [
    { method: "apply", input: { consent: { project: true, packages: "allow" } } },
    { method: "query", input: { command: "init", options: {} } },
    {
      method: "query",
      input: { command: "add", source: "lib.json", options: { components: ["a"], yes: true } },
    },
  ]) {
    const reply = spawnSync(native, ["--regpick-project-read-v1"], {
      input: JSON.stringify({ cwd, offline: true, request }) + "\n",
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ifError(reply.error);
    assert.equal(JSON.parse(reply.stdout).error.code, "ValidationError");
  }
  assert.deepEqual(await readdir(cwd), ["lib.json"]);
});

test(
  "aborting a pending SDK request leaves an independent client running",
  { timeout: 8000 },
  async (t) => {
    const { cwd } = project(t);
    const controller = new AbortController();
    const url = await fixtureServer(t, (req, res) => {
      if (req.url === "/blocked") return controller.abort();
      res.end(JSON.stringify([{ name: "a", files: [] }]));
    });
    const reader = sdk.createRegpick({ cwd, signal: controller.signal });
    const other = sdk.createRegpick({ cwd });
    const [cancelled, result] = await Promise.all([
      reader.list(url + "/blocked"),
      other.list(url + "/ok"),
    ]);
    assert.equal(cancelled.error.code, "UserCancelled");
    assert.equal(result.components[0].name, "a");
    assert.equal((await reader.status()).error.code, "UserCancelled");
    assert.deepEqual(await readdir(cwd), []);
  },
);

const deny = { project: true, packages: "deny" };

test("JS and Rust can resume each other's drafts and apply the same reviewed plan", async (t) => {
  const { cwd, write } = project(t);
  const registry = "lib.json";
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
  const manifest = (version) =>
    write(registry, [
      { name: "a", version, files: paths.map((target) => ({ target, content: version + "\n" })) },
    ]);
  manifest("1.0.0");
  for (const path of paths.slice(0, 3)) write(path, "local\n");
  const op = {
    kind: "add",
    registry,
    components: ["a", "a"],
    saveBase: false,
    overwrite: false,
    portable: false,
  };
  const reader = sdk.openProject({ cwd });
  const reference = npm.openProject({ cwd });
  const draft = await reader.plan(op, { diff: true });
  assert.equal(draft.status, "needs_decision");
  assert.deepEqual(draft, await reference.plan(op, { diff: true }));
  const conflicts = await reader.reviewConflicts(op);
  assert.deepEqual(conflicts, await reference.reviewConflicts(op));
  assert.equal(draft.draftId, conflicts.draft.draftId);
  const keep = [{ id: draft.questions[2].id, choice: "local" }];
  const partial = await reference.resolve(draft, keep);
  assert.deepEqual(await reader.resolve(conflicts.draft, keep), partial);
  assert.equal(partial.status, "needs_decision");
  const finish = [
    { id: partial.questions[0].id, choice: "local" },
    { id: partial.questions[1].id, choice: "registry" },
  ];
  // Presentation never participates in replay, even if it is not JSON.
  const untrusted = structuredClone(partial);
  untrusted.questions = [1n, untrusted];
  const ready = await reader.resolve(untrusted, finish);
  assert.deepEqual(ready, await reference.resolve(partial, finish));
  assert.equal(ready.status, "ready");
  const applied = await npmWriter({ cwd }).apply(ready.ref, deny);
  assert.deepEqual(applied, { status: "applied", planId: ready.ref.planId, packages: "none" });
  assert.deepEqual(await reader.resolve(draft, keep), { status: "stale" });
  manifest("2.0.0");
  write("b.ts", "editable\n");
  const update = {
    kind: "update",
    components: ["a"],
    exclude: [],
    merge: true,
    saveBase: false,
    reviewDocuments: false,
  };
  const fresh = await reader.plan(update);
  assert.deepEqual(fresh, await reference.plan(update));
  assert.equal(fresh.status, "needs_decision");
  const accept = [{ id: fresh.questions[0].id, choice: "registry" }];
  const changed = await reader.resolve(fresh, accept, { explain: true, diff: true });
  assert.equal(changed.status, "ready");
  assert.deepEqual(changed, await reference.resolve(fresh, accept, { explain: true, diff: true }));
  write("b.ts", "edited again\n");
  assert.deepEqual(await reader.resolve(fresh, accept), { status: "stale" });
});

test("bulk file answers discard newly inactive questions and retain shared dependencies", async (t) => {
  const { cwd, write } = project(t);
  const registry = "lib.json";
  const graph = { shared: [], leaf: [], parent: ["leaf", "shared"], other: ["shared"] };
  write(
    registry,
    Object.entries(graph).map(([name, registryDependencies]) => ({
      name,
      registryDependencies,
      files: [{ target: name + ".ts", content: "new" }],
    })),
  );
  write("leaf.ts", "local");
  write("parent.ts", "local");
  write("other.ts", "local");
  const op = { kind: "add", registry, components: ["parent", "other"] };
  const reader = sdk.openProject({ cwd });
  const reference = npm.openProject({ cwd });
  const draft = await reference.plan(op);
  assert.deepEqual(await reader.plan(op), draft);
  const id = (name) => draft.questions.find((q) => q.component === name).id;
  const keep = [{ ids: [id("leaf"), id("parent")], choice: "local" }];
  const next = await reader.resolve(draft, keep);
  assert.deepEqual(next, await reference.resolve(draft, keep));
  assert.equal(next.replay.answers.length, 1);
  const accept = [{ id: id("other"), choice: "registry" }];
  const ready = await reader.resolve(next, accept);
  assert.deepEqual(ready, await reference.resolve(next, accept));
  assert.deepEqual(
    ready.view.components.map((c) => c.name),
    ["shared", "other"],
  );
  for (const selection of [
    [{ ids: [id("leaf"), id("leaf")], choice: "local" }],
    [
      { id: id("leaf"), choice: "skip-component" },
      { id: id("parent"), choice: "registry" },
    ],
    [{ ids: [id("leaf"), "1".repeat(64)], choice: "local" }],
  ]) {
    const response = await reader.resolve(draft, selection);
    assert.deepEqual(response, await reference.resolve(draft, selection));
    assert.equal(response.error.code, "ValidationError");
  }
});

test("tracking binds originals and removal binds every inspected file, including kept edits", async (t) => {
  const { cwd, write } = project(t);
  const registry = "track.json";
  const config = { cwd, offline: true };
  const reference = npm.openProject(config);
  const reader = sdk.openProject(config);
  const writer = npmWriter(config);
  const names = ["a", "b", "c"];
  write(
    registry,
    names.map((name) => ({ name, files: [{ target: name + ".ts", content: name + "\n" }] })),
  );
  const compare = async (op, status, display = {}) => {
    const a = await reader.plan(op, display);
    const b = await reference.plan(op, display);
    assert.deepEqual(a, b);
    assert.equal(a.status, status);
    return a;
  };
  const op = { kind: "track", registry, components: ["a"] };
  await compare(op, "blocked", { diff: true });
  for (const name of names) write(name + ".ts", name + "\n");
  const ready = await compare(op, "ready");
  assert.equal((await writer.apply(ready.ref, deny)).status, "applied");
  await compare(op, "unchanged");
  const mixed = await compare({ ...op, components: names, portable: true }, "ready");
  assert.equal((await writer.apply(mixed.ref, deny)).status, "applied");
  write("a.ts", "edit\n");
  await rm(join(cwd, "c.ts"));
  const remove = { kind: "remove", registry, components: names };
  const first = await compare(remove, "ready");
  assert.deepEqual(
    first.view.components.flatMap((c) => c.files.map((f) => f.action)),
    ["keep_modified", "delete", "missing"],
  );
  write("a.ts", "another edit\n");
  const second = await compare(remove, "ready");
  assert.notEqual(first.ref.planId, second.ref.planId);
  assert.deepEqual(await writer.apply(first.ref, deny), { status: "stale" });
  assert.equal((await writer.apply(second.ref, deny)).status, "applied");
});

test("tracking a verified Git original binds the commit and omits the display diff", async (t) => {
  const { cwd, write, run } = project(t);
  const registry = "git.json";
  write(registry, [{ name: "git", files: [{ target: "git.ts", content: "base\n" }] }]);
  write("git.ts", "base\n");
  const git = (...args) => {
    const call = run("git", ...args);
    assert.equal(call.status, 0, call.stderr);
    return call.stdout.trim();
  };
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("add", registry, "git.ts");
  git(
    "-c",
    "user.name=Regpick",
    "-c",
    "user.email=tests@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "install files",
  );
  write("git.ts", "my changes\n");
  const op = { kind: "track", registry, components: ["git"], from: "HEAD" };
  const reader = sdk.openProject({ cwd });
  const ready = await reader.plan(op, { diff: true });
  assert.deepEqual(ready, await npm.openProject({ cwd }).plan(op, { diff: true }));
  assert.equal(ready.status, "ready");
  assert.equal(ready.view.commit, git("rev-parse", "HEAD"));
  assert.deepEqual(ready.ref, (await reader.plan(op)).ref);
  assert.equal((await npmWriter({ cwd }).apply(ready.ref, deny)).status, "applied");
});

test("shared member questions bind owners, redact values and drop answers after a skip", async (t) => {
  const { cwd, write } = project(t);
  const registry = "lib.json";
  const path = "theme.json";
  write("regpick.config.json", { install: { jsonTargets: [path] } });
  const fixture = (value) =>
    write(
      registry,
      ["a", "b"].map((name) => ({
        name,
        files: [],
        jsonProperties: [
          { path, pointer: "/theme/size", value },
          { path, pointer: "/theme/radius", value },
        ],
      })),
    );
  fixture(8);
  write(path, { theme: {}, private: "sensitive unrelated text" });
  const reader = sdk.openProject({ cwd });
  const reference = npm.openProject({ cwd });
  const writer = npmWriter({ cwd });
  const initial = await reader.plan({ kind: "add", registry, components: ["a", "b"] });
  assert.equal((await writer.apply(initial.ref, deny)).status, "applied");
  write(path, { theme: { size: 11, radius: 14 }, private: "sensitive unrelated text" });
  fixture(12);
  const op = { kind: "update", reviewDocuments: true };
  const draft = await reader.plan(op);
  assert.deepEqual(draft, await reference.plan(op));
  assert.equal(draft.status, "needs_decision");
  assert.doesNotMatch(JSON.stringify(draft), /sensitive|unrelated/);
  const conflicts = await reader.reviewConflicts(op);
  assert.deepEqual(conflicts, await reference.reviewConflicts(op));
  assert.deepEqual(conflicts.draft, draft);
  const [first, second] = draft.documents;
  const answers = [
    { id: first.id, choice: "local" },
    { id: second.owners[0].id, choice: "skip-component" },
  ];
  const skipped = await reference.resolve(draft, answers);
  assert.deepEqual(await reader.resolve(draft, answers), skipped);
  assert.equal(skipped.documents.length, 2);
  assert.equal(skipped.documents[0].allowRegistry, false);
  const reject = {
    ...skipped,
    documents: skipped.documents.map((q) => ({ ...q, allowRegistry: true })),
  };
  const decision = [{ id: skipped.documents[0].id, choice: "registry" }];
  assert.deepEqual(
    await reader.resolve(reject, decision),
    await reference.resolve(reject, decision),
  );
  assert.equal((await reader.resolve(reject, decision)).error.code, "ValidationError");
  const keep = (q) => [{ ids: q.documents.map((d) => d.id), choice: "local" }];
  // Remaining owners require different values. Neither local nor registry
  // is admissible until the incompatible ownership is resolved.
  const refused = await reader.resolve(skipped, keep(skipped));
  assert.deepEqual(refused, await reference.resolve(skipped, keep(skipped)));
  assert.equal(refused.error.code, "ValidationError");
  const accepted = await reader.resolve(draft, keep(draft));
  assert.deepEqual(accepted, await reference.resolve(draft, keep(draft)));
  assert.equal(accepted.status, "ready");
  assert.equal((await writer.apply(accepted.ref, deny)).status, "applied");
});

test("keeping all edited files on removal does not add a package manifest observation", async (t) => {
  const { cwd, write } = project(t);
  const registry = "lib.json";
  const path = "theme.json";
  write("regpick.config.json", { install: { jsonTargets: [path] } });
  write(path, "{}");
  write("package.json", { dependencies: { "package-a": "^1" } });
  write(registry, [
    {
      name: "a",
      dependencies: ["package-a@^1"],
      files: [{ target: "a.ts", content: "incoming" }],
      jsonProperties: [{ path, pointer: "/size", value: 2 }],
    },
  ]);
  const reader = sdk.openProject({ cwd });
  const writer = npmWriter({ cwd });
  const add = await reader.plan({ kind: "add", registry, components: ["a"] });
  assert.equal((await writer.apply(add.ref, deny)).status, "applied");
  write("a.ts", "local");
  write(path, { size: 3 });
  const remove = { kind: "remove", components: ["a"] };
  const ready = await reader.plan(remove);
  assert.deepEqual(ready, await npm.openProject({ cwd }).plan(remove));
  assert.equal((await writer.apply(ready.ref, deny)).status, "applied");
});
