// Compare the public package bindings to pinned npm 0.99.1. The staged
// executable is the real Cargo binary. Removing it must fail closed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { cp, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  sdk as npm,
  parseRegpickResult as parseLegacy,
  review as npmReview,
  openWriter as npmWriter,
} from "../../verification/legacy/index.mjs";
import { parseRegpickResult } from "../../dist/result.mjs";
import { installLocal, target } from "../distribution.mjs";
import { native, project, fixtureServer } from "./parity/project.mjs";

const stage = await mkdtemp(join(tmpdir(), "regpick-sdk-"));
let executable;
let sdk;
let nativeWriter;
let nativeReview;
before(async () => {
  process.env.REGPICK_CACHE_DIR = join(stage, "cache");
  for (const entry of ["dist", "package.json", "node_modules/jiti"]) {
    await cp(entry, join(stage, entry), { recursive: true });
  }
  executable = await installLocal(stage, native);
  nativeReview = await import(pathToFileURL(join(stage, "dist/review.mjs")).href);
  sdk = await import(pathToFileURL(join(stage, "dist/config.mjs")).href);
  nativeWriter = (await import(pathToFileURL(join(stage, "dist/write.mjs")).href)).openWriter;
});
after(() => rm(stage, { force: true, recursive: true, maxRetries: 3 }));

test("a local engine build never follows an existing package directory link", async (t) => {
  const { cwd } = project(t);
  const external = join(cwd, "external");
  await mkdir(external);
  await symlink(external, join(cwd, "node_modules"), "junction");
  await assert.rejects(installLocal(cwd, native), /Refusing/);
  assert.deepEqual(await readdir(external), []);
});

test("a local engine build protects hard-linked files in the staged dependency", async (t) => {
  for (const name of [join("bin", target.bin), "package.json"]) {
    const { cwd, write } = project(t);
    const dir = join(cwd, "node_modules", target.name);
    await mkdir(join(dir, "bin"), { recursive: true });
    const external = join(cwd, "original");
    write("original", "keep");
    await link(external, join(dir, name));
    await assert.rejects(installLocal(cwd, native), /Refusing/);
    assert.equal(await readFile(external, "utf8"), "keep");
  }
});

test("the SDK distinguishes invalid directory bytes from a literal replacement character", async (t) => {
  const { cwd } = project(t);
  const literal = join(cwd, "ui-\ufffd");
  await mkdir(literal);
  const clients = [sdk.createRegpick, sdk.openProject, nativeWriter];
  for (const create of clients) {
    assert.throws(() => create({ cwd: join(cwd, "ui-\ud800") }), /UTF-8/);
    create({ cwd: literal });
  }
  assert.equal((await sdk.openProject({ cwd: literal }).status()).status, "ok");
  if (process.platform !== "linux") return;
  const bytes = Buffer.concat([Buffer.from(join(cwd, "ui-")), Buffer.from([255])]);
  const alias = join(cwd, "alias");
  await mkdir(bytes);
  await symlink(bytes, alias);
  for (const create of clients) assert.throws(() => create({ cwd: alias }), /UTF-8/);

  // process.cwd() already replaced the bad byte. Start the caller via a
  // valid alias so only the inherited directory has this ambiguity.
  const script = `
    import assert from "node:assert/strict";
    import {openProject} from ${JSON.stringify(pathToFileURL(join(stage, "dist/config.mjs")).href)};
    assert.throws(() => openProject(), /UTF-8/);
    assert.throws(() => openProject({cwd: "missing"}), /UTF-8/);
    openProject({cwd: ${JSON.stringify(literal)}});
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: alias });
  assert.equal(child.status, 0, child.stderr.toString());
  assert.deepEqual(await readdir(literal), []);
});

test("the npm launcher refuses ambiguous arguments before selecting a project", async (t) => {
  const { cwd } = project(t);
  const literal = join(cwd, "ui-\ufffd");
  await mkdir(literal);
  const run = (...args) =>
    spawnSync(process.execPath, [join(stage, "dist/index.mjs"), ...args], {
      cwd,
      encoding: "utf8",
    });
  const result = run("status", "--cwd", literal, "--json");
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.error.code, "ValidationError");
  assert.match(report.error.message, /U\+FFFD/);
  const init = run("init", "--cwd", literal, "--yes");
  assert.equal(init.status, 1);
  assert.match(init.stderr, /U\+FFFD/);
  assert.deepEqual(await readdir(literal), []);
});

test("the SDK preserves literal flags and commas and captures inputs before yielding", async (t) => {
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

async function exchange(channel, input) {
  // Keep the request pipe open until the worker exits. EOF is an abort,
  // which must not race the semantic validation we are testing.
  const worker = spawn(native, ["--regpick-project-" + channel + "-v1"], { timeout: 5000 });
  const chunks = [];
  worker.stdout.on("data", (chunk) => chunks.push(chunk));
  worker.stdin.write(JSON.stringify(input) + "\n");
  const [code] = await once(worker, "close");
  assert.equal(code, 0);
  const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.equal(reply.version, 1);
  return reply;
}

test("SDK writes require a known envelope version and an explicit, complete grant", async (t) => {
  const { cwd, write } = project(t);
  write("lib.json", [{ name: "a", files: [{ target: "a.ts", content: "x" }] }]);
  const input = { kind: "add", registry: "lib.json", components: ["a"] };
  const query = { method: "plan", input: { request: input, display: {} } };
  const projectRequest = { cwd, offline: true };
  const reply = await exchange("read", { version: 1, ...projectRequest, request: query });
  assert.equal(reply.value?.status, "ready", JSON.stringify(reply));
  const writeRequest = { reference: reply.value.ref, consent: { project: true, packages: "deny" } };
  for (const [channel, request] of [
    ["read", query],
    ["write", writeRequest],
  ]) {
    for (const version of [undefined, 0, 2, "1"]) {
      const failure = await exchange(channel, { version, ...projectRequest, request });
      assert.equal(failure.error?.code, "ValidationError", JSON.stringify(failure));
      assert.equal(failure.value, undefined);
    }
  }
  for (const consent of [
    { project: false, packages: "allow" },
    { project: true },
    { project: true, packages: "unknown" },
    { project: true, packages: "deny", install: true },
    [true, "deny"],
    { project: true, packages: { deny: null } },
  ]) {
    const failure = await exchange("write", {
      version: 1,
      ...projectRequest,
      request: { ...writeRequest, consent },
    });
    assert.equal(failure.error?.code, "ValidationError", JSON.stringify(failure));
    assert.equal(failure.value, undefined);
  }
  const { reference, consent } = writeRequest;
  for (const malformed of [
    [1, cwd, true, writeRequest],
    { version: 1, ...projectRequest, request: [reference, consent] },
    {
      version: 1,
      ...projectRequest,
      request: {
        reference: [1, reference.request, [], reference.planId],
        consent,
      },
    },
  ]) {
    const failure = await exchange("write", malformed);
    assert.equal(failure.error?.code, "ValidationError", JSON.stringify(failure));
    assert.equal(failure.value, undefined);
  }
  assert.deepEqual(await readdir(cwd), ["lib.json"]);
});

test("data on the reader pipe cannot request a mutation", async (t) => {
  const { cwd, write } = project(t);
  write("lib.json", [{ name: "a", files: [{ target: "a.ts", content: "a" }] }]);
  for (const request of [
    { method: "apply", input: { consent: { project: true, packages: "allow" } } },
    { method: { query: null }, input: { command: "status", options: {} } },
    { method: "query", input: { command: { status: null }, options: {} } },
    { method: "query", input: ["status", {}] },
    { method: "plan", input: [{ kind: "update" }, [], null, {}] },
    { method: "query", input: { command: "init", options: {} } },
    {
      method: "query",
      input: { command: "add", options: { registry: "lib.json", components: ["a"], yes: true } },
    },
    ...[
      { command: "status", options: { overwrite: false } },
      { command: "doctor", options: { registry: "lib.json" } },
      { command: "list", options: { source: null } },
      { command: "list", options: { source: "\ufefflib.json" } },
      { command: "validate", options: { source: "lib.json", components: ["a"] } },
      { command: "validate", options: { source: "lib.json", format: "typo" } },
      { command: "add", options: { registry: "lib.json", components: ["a"], from: "HEAD" } },
      { command: "track", options: { registry: "lib.json", components: [] } },
      { command: "remove", options: { components: [" a"] } },
      { command: "update", options: { components: [] } },
      { command: "update", options: { exclude: null } },
      { command: "update", options: { candidate: "lib.json" } },
      { command: "candidate", options: { registry: "lib.json" } },
      { command: "candidate", options: { candidate: "next.json" } },
    ].map((input) => ({ method: "query", input })),
  ]) {
    const reply = await exchange("read", { version: 1, cwd, offline: true, request });
    assert.equal(reply.error?.code, "ValidationError", JSON.stringify(request));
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

test("the project pipes require named decisions and string tags before applying a plan", async (t) => {
  const { cwd, write } = project(t);
  write("lib.json", [{ name: "a", files: [{ target: "a.ts", content: "proposed" }] }]);
  write("a.ts", "original");
  const reader = sdk.openProject({ cwd, offline: true });
  const op = { kind: "add", registry: "lib.json", components: ["a"] };
  const draft = await reader.plan(op);
  assert.equal(draft.status, "needs_decision");
  const { id } = draft.questions[0];
  const answer = { id, choice: "registry" };
  const ready = await reader.resolve(draft, [answer]);
  assert.equal(ready.status, "ready");
  const { draftId } = draft;
  async function reject(mode, request) {
    const result = await exchange(mode, { version: 1, cwd, offline: true, request });
    assert.equal(result.error?.code, "ValidationError", JSON.stringify(result));
    assert.equal(result.value, undefined);
  }
  await reject("read", { method: "query", input: ["update", {}] });
  await reject("read", { method: "plan", input: [op, [], { draftId, answers: [answer] }, {}] });
  for (const fields of [
    { display: [false, false] },
    { resume: [draftId, [answer]] },
    { resume: { draftId, answers: [["registry", id]] } },
    { resume: { draftId, answers: [{ ids: [id], choice: { registry: null } }] } },
  ]) {
    await reject("read", { method: "plan", input: { request: op, display: {}, ...fields } });
  }
  for (const invalid of [["registry", id], { id, choice: { registry: null } }]) {
    const reference = { ...ready.ref, answers: [invalid] };
    await reject("write", { reference, consent: deny });
    assert.equal(await readFile(join(cwd, "a.ts"), "utf8"), "original");
    assert.deepEqual((await readdir(cwd)).sort(), ["a.ts", "lib.json"]);
  }
  assert.equal(
    (await nativeWriter({ cwd, offline: true }).apply(ready.ref, deny)).status,
    "applied",
  );
  assert.equal(await readFile(join(cwd, "a.ts"), "utf8"), "proposed");
});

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
  for (const fields of [{ answers: keep }, { resume: null }]) {
    const reply = await exchange("read", {
      version: 1,
      cwd,
      offline: false,
      request: { method: "plan", input: { request: op, ...fields, display: {} } },
    });
    assert.equal(reply.error?.code, "ValidationError", JSON.stringify(reply));
  }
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
  write("a.ts", "a\n");
  for (const components of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    const mixed = await compare({ ...op, components }, "blocked", { diff: true });
    assert.equal(mixed.view.status, "unverified");
    assert.equal("ref" in mixed, false);
  }
  for (const name of ["b", "c"]) write(name + ".ts", name + "\n");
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

test("document choices retain replay order within the same ID after an owner skip", async (t) => {
  const { cwd, write } = project(t);
  const registry = "lib.json";
  const path = "tokens.json";
  // A short input can mask an unstable sort. Skipping another owner asks
  // all surviving questions again with their original IDs.
  const keys = Array.from({ length: 32 }, (_, i) => "size" + i);
  const item = (name, keys, value) => ({
    name,
    files: [],
    jsonProperties: keys.map((key) => ({ path, pointer: "/theme/" + key, value })),
  });
  const catalog = (value) =>
    write(registry, [item("sizes", keys, value), item("accent", ["accent"], value)]);
  write("regpick.config.json", { install: { jsonTargets: [path] } });
  write(path, { theme: {} });
  catalog(1);
  const options = { cwd, offline: true };
  const reader = sdk.openProject(options);
  const reference = npm.openProject(options);
  const writer = nativeWriter(options);
  const initial = await reader.plan({ kind: "add", registry, components: ["sizes", "accent"] });
  assert.equal((await writer.apply(initial.ref, deny)).status, "applied");
  const theme = (value) => Object.fromEntries(keys.map((key) => [key, value]));
  write(path, { theme: { ...theme(5), accent: 5 } });
  catalog(2);
  const op = { kind: "update", reviewDocuments: true };
  const draft = await reader.plan(op);
  assert.deepEqual(draft, await reference.plan(op));
  const accent = draft.documents.find((q) => q.conflict.pointer === "/theme/accent");
  const first = draft.documents
    .filter((q) => q !== accent)
    .map((q) => ({ id: q.id, choice: "local" }));
  const answers = [...first, { id: accent.owners[0].id, choice: "skip-component" }];
  const next = await reader.resolve(draft, answers);
  assert.deepEqual(next, await reference.resolve(draft, answers));
  const again = first.map(({ id }) => ({ id, choice: "registry" }));
  const plan = await reader.resolve(next, again);
  const approved = await reference.resolve(next, again);
  assert.equal(plan.status, "ready");
  assert.equal(approved.status, "ready");
  assert.deepEqual(plan.ref.answers, [...answers, ...again]);
  assert.deepEqual(plan.ref, approved.ref);
  // Even the superseded choice is part of the approval history.
  const edited = plan.ref.answers.with(0, again[0]);
  assert.equal((await writer.apply({ ...plan.ref, answers: edited }, deny)).status, "stale");
  assert.equal((await writer.apply(approved.ref, deny)).status, "applied");
  const actual = JSON.parse(await readFile(join(cwd, path), "utf8"));
  assert.deepEqual(actual.theme, { ...theme(2), accent: 5 });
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

test("the native writer replays the complete update, binds answers and protects edited data", async (t) => {
  const { cwd, write, run } = project(t);
  const registry = "lib.json";
  const set = (version, content) =>
    write(registry, [{ name: "a", version, files: [{ target: "a.ts", content }] }]);
  const read = () => readFile(join(cwd, "a.ts"), "utf8");
  const reader = sdk.openProject({ cwd });
  const writer = nativeWriter({ cwd });
  const remote = npm.openProject({ cwd });
  set("1.0.0", "one\ntwo\nthree\n");
  const add = await remote.plan({ kind: "add", registry, components: ["a"], portable: true });
  assert.equal((await writer.apply(add.ref, deny)).status, "applied");
  set("2.0.0", "one\ntwo\nTHREE\n");
  write("a.ts", "ONE\ntwo\nthree\n");
  const op = { kind: "update", merge: true, portable: true };
  const merge = await reader.plan(op);
  assert.deepEqual(merge, await remote.plan(op));
  assert.equal(merge.view.components[0].files.details[0].action, "merge");
  const copy = structuredClone(merge.ref);
  const pending = writer.apply(copy, deny);
  copy.request.overwrite = true;
  copy.planId = "0".repeat(64);
  assert.deepEqual(await pending, {
    status: "applied",
    planId: merge.ref.planId,
    packages: "none",
  });
  assert.equal(await read(), "ONE\ntwo\nTHREE\n");
  assert.deepEqual(await writer.apply(merge.ref, deny), { status: "stale" });

  set("3.0.0", "conflicting\ntwo\nTHREE\n");
  const draft = await reader.plan(op);
  assert.equal(draft.status, "needs_decision");
  const id = draft.questions[0].id;
  const decision = (choice) => [{ id, choice }];
  const local = await reader.resolve(draft, decision("local"));
  const accept = await remote.resolve(draft, decision("registry"));
  assert.equal(local.status, "ready");
  assert.notEqual(local.ref.planId, accept.ref.planId);
  assert.notEqual(
    run(native, "update", "--merge", "--portable", "--expect-plan", local.ref.planId, "--yes")
      .status,
    0,
  );
  for (const ref of [
    { ...local.ref, answers: [] },
    { ...local.ref, answers: decision("registry") },
    { ...local.ref, planId: "f".repeat(64) },
    { ...accept.ref, answers: decision("local") },
  ]) {
    assert.deepEqual(await writer.apply(ref, deny), { status: "stale" });
  }
  for (const consent of [{ project: false, packages: "allow" }, { project: true }, undefined]) {
    assert.equal((await writer.apply(local.ref, consent)).error.code, "ValidationError");
  }
  set("3.0.1", "changed again\n");
  assert.deepEqual(await writer.apply(local.ref, deny), { status: "stale" });
  set("3.0.0", "conflicting\ntwo\nTHREE\n");
  write("a.ts", "saved by an editor");
  assert.deepEqual(await writer.apply(accept.ref, deny), { status: "stale" });
  assert.equal(await read(), "saved by an editor");
  write("a.ts", "ONE\ntwo\nTHREE\n");
  const controller = new AbortController();
  controller.abort();
  const stopped = await nativeWriter({ cwd, signal: controller.signal }).apply(local.ref, deny);
  assert.equal(stopped.error.code, "UserCancelled");
  write(".regpick-journal.json", "unreadable");
  assert.deepEqual(await writer.apply(local.ref, deny), { status: "recovery_required" });
  assert.equal(await readFile(join(cwd, ".regpick-journal.json"), "utf8"), "unreadable");
  await rm(join(cwd, ".regpick-journal.json"));
  assert.equal((await writer.apply(local.ref, deny)).status, "applied");
  assert.equal(await read(), "ONE\ntwo\nTHREE\n");
  set("4.0.0", "FOUR\ntwo\nTHREE\n");
  const next = await remote.plan(op);
  const replace = await remote.resolve(next, [{ id: next.questions[0].id, choice: "registry" }]);
  assert.equal((await writer.apply(replace.ref, deny)).status, "applied");
  assert.equal(await read(), "FOUR\ntwo\nTHREE\n");
});

test(
  "package consent precedes all project effects and a manager cannot corrupt the response",
  { timeout: 15000 },
  async (t) => {
    const { cwd, write } = project(t);
    const registry = "lib.json";
    write(registry, [
      { name: "a", files: [{ target: "a.ts", content: "x" }], dependencies: ["dep"] },
    ]);
    write(
      "regpick.config.mjs",
      `export default {plugins:[{type:"package-manager",apiVersion:1,version:"1",name:"local",
    detect:()=>true,buildInstallCommands:()=>[{command:process.execPath,args:["manager.cjs"]}]}]}`,
    );
    write(
      "manager.cjs",
      `
    const fs = require("node:fs");
    if (fs.readFileSync(0).length) process.exit(21);
    console.log(JSON.stringify({status:"forged"}));
    console.error("mock diagnostic");
    fs.appendFileSync("calls","x");
  `,
    );
    const request = { kind: "add", registry, components: ["a"], portable: true };
    const reference = await npm.openProject({ cwd }).plan(request);
    const writer = nativeWriter({ cwd });
    assert.equal(reference.execution.kind, "install");
    const original = await readdir(cwd);
    const denied = await writer.apply(reference.ref, deny);
    assert.equal(denied.error.code, "ValidationError");
    assert.deepEqual(await readdir(cwd), original);
    const apply = () => writer.apply(reference.ref, { project: true, packages: "allow" });
    assert.deepEqual(await apply(), {
      status: "applied",
      planId: reference.ref.planId,
      packages: "installed",
    });
    assert.deepEqual(await apply(), { status: "stale" });
    assert.equal(await readFile(join(cwd, "calls"), "utf8"), "x");
  },
);

test(
  "cancelling an active manager reports committed files and requires recovery before retry",
  { timeout: 15000 },
  async (t) => {
    const { cwd, write } = project(t);
    const controller = new AbortController();
    const url = await fixtureServer(t, () => controller.abort());
    write("lib.json", [
      { name: "a", files: [{ target: "a.ts", content: "x" }], dependencies: ["dep"] },
    ]);
    write(
      "regpick.config.mjs",
      `export default {plugins:[{type:"package-manager",apiVersion:1,version:"1",name:"local",
        detect:()=>true,buildInstallCommands:()=>[{command:process.execPath,args:["manager.cjs"]}]}]}`,
    );
    write("manager.cjs", `require("node:http").get(${JSON.stringify(url)})`);
    const ready = await sdk
      .openProject({ cwd })
      .plan({ kind: "add", registry: "lib.json", components: ["a"] });
    assert.equal(ready.status, "ready");
    const consent = { project: true, packages: "allow" };
    const receipt = await nativeWriter({ cwd, signal: controller.signal }).apply(
      ready.ref,
      consent,
    );
    assert.equal(await readFile(join(cwd, "a.ts"), "utf8"), "x");
    assert.ok((await readdir(cwd)).includes("regpick.lock.json"));
    assert.deepEqual(await nativeWriter({ cwd }).apply(ready.ref, consent), {
      status: "recovery_required",
    });
    assert.equal(receipt.status, "packages_failed", JSON.stringify(receipt));
    assert.equal(receipt.planId, ready.ref.planId);
    assert.equal(receipt.error.code, "UserCancelled");
  },
);

test(
  "aborting the writer during replay releases the lock and makes no project change",
  { timeout: 15000 },
  async (t) => {
    const { cwd } = project(t);
    const controller = new AbortController();
    let requests = 0;
    const registry = await fixtureServer(t, (_request, response) => {
      requests++;
      response.setHeader("Cache-Control", "no-store");
      if (requests === 2) return controller.abort();
      response.end(JSON.stringify([{ name: "a", files: [{ target: "a.ts", content: "x" }] }]));
    });
    const reader = sdk.openProject({ cwd });
    const ready = await reader.plan({ kind: "add", registry, components: ["a"] });
    assert.equal(ready.status, "ready", JSON.stringify(ready));
    const result = await nativeWriter({ cwd, signal: controller.signal }).apply(ready.ref, deny);
    assert.equal(result.error.code, "UserCancelled");
    assert.deepEqual(await readdir(cwd), []);
    assert.equal((await nativeWriter({ cwd }).apply(ready.ref, deny)).status, "applied");
    assert.equal(requests, 3);
  },
);

test("large repeated previews agree across clients and an interrupted search cannot apply", async (t) => {
  const { cwd, write, run } = project(t);
  const registry = "text.json";
  const set = (version, content) =>
    write(registry, [{ name: "a", version, files: [{ target: "a.txt", content }] }]);
  const lines = Array.from({ length: 19999 }, (_, i) => "line " + i + "\n");
  const registryText = lines.map((s, i) => (i % 20 === 0 ? "replacement " + i + "\n" : s)).join("");
  const local = [...lines];
  local[1] = "local\n";
  set("1.0.0", lines.join(""));
  const reader = sdk.openProject({ cwd });
  const writer = nativeWriter({ cwd });
  const add = await reader.plan({ kind: "add", registry, components: ["a"], portable: true });
  assert.equal((await writer.apply(add.ref, deny)).status, "applied");
  set("2.0.0", registryText);
  write("a.txt", local.join(""));
  const op = { kind: "update", merge: true, portable: true };
  const options = ["update", "--merge", "--portable"];
  const first = await reader.plan(op);
  assert.equal(first.status, "ready", JSON.stringify(first.error));
  assert.equal(first.view.components[0].files.details[0].action, "merge");
  const id = first.ref.planId;
  assert.match(id, /^[a-f0-9]{64}$/);
  for (const repeat of await Promise.all([reader.plan(op), reader.plan(op, { diff: true })])) {
    assert.equal(repeat.ref?.planId, id);
    assert.equal(repeat.view.components[0].files.details[0].action, "merge");
  }
  const preview = run(native, ...options, "--dry-run", "--json");
  assert.equal(JSON.parse(preview.stdout).planId, id);
  const apply = () => run(native, ...options, "--yes", "--expect-plan", id);
  const read = (name) => readFile(join(cwd, name), "utf8");
  const before = await read("regpick.lock.json");
  // A concentrated edit band forces both extreme paths to explore a
  // large frontier across nested splits, even though D is below 2048.
  set("2.0.0", "new\n".repeat(1001) + lines.slice(1000).join(""));
  for (const refused of [await reader.plan(op), await writer.apply(first.ref, deny)]) {
    assert.equal(refused.status, "error", JSON.stringify(refused).slice(0, 320));
    assert.match(refused.error.message, /work limit exceeded/);
    assert.ok(!("ref" in refused));
  }
  const blocked = apply();
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr + blocked.stdout, /work limit exceeded/);
  assert.equal(await read("a.txt"), local.join(""));
  assert.equal(await read("regpick.lock.json"), before);
  set("2.0.0", registryText);
  const applied = apply();
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(await read("a.txt"), registryText.replace("line 1\n", "local\n"));
});

for (const [issue, incoming] of [
  ["too_large", "x\n".repeat(20001)],
  ["too_complex", "x\n"],
]) {
  test(issue + " agrees across clients and preserves only equivalent approvals", async (t) => {
    const { cwd, write, run } = project(t);
    const registry = "text.json";
    const set = (content) =>
      write(registry, [{ name: "a", files: [{ target: "a.txt", content }] }]);
    const base = Array.from({ length: 3000 }, (_, i) => "line " + i + "\n").join("");
    const local = "local\n" + base;
    set(base);
    const previous = npm.openProject({ cwd });
    const add = await previous.plan({ kind: "add", registry, components: ["a"], portable: true });
    assert.equal((await npmWriter({ cwd }).apply(add.ref, deny)).status, "applied");
    set(incoming);
    write("a.txt", local);
    const read = (path) => readFile(join(cwd, path), "utf8");
    const before = await read("regpick.lock.json");
    const reader = sdk.openProject({ cwd });
    const writer = nativeWriter({ cwd });
    const op = { kind: "update", merge: true };
    const draft = await reader.plan(op);
    assert.equal(draft.status, "needs_decision");
    const [question] = draft.questions;
    assert.equal(question.issue, issue);
    assert.ok(!("limit" in question));
    const review = await reader.reviewConflicts(op);
    assert.equal(review.conflicts[0].reason, issue);
    assert.equal(review.conflicts[0].id, question.id);
    assert.deepEqual(review.draft, draft);

    const preview = await sdk.createRegpick({ cwd }).planUpdate({ merge: true });
    assert.equal(preview.components[0].files.details[0].mergeIssue, issue);
    const saved = await npm.createRegpick({ cwd }).planUpdate({ merge: true });
    assert.equal(saved.components[0].files.details[0].mergeIssue, "too_large");
    assert.deepEqual(parseRegpickResult(JSON.stringify(saved)), {
      status: "parsed",
      result: saved,
    });
    for (const args of [
      ["update", "--dry-run"],
      ["conflicts", "update"],
    ]) {
      const { stdout } = run(native, ...args, "--merge", "--json");
      const parsed = parseRegpickResult(stdout);
      assert.equal(parsed.status, "parsed", stdout);
      if (args[0] === "update") assert.deepEqual(parsed.result, preview);
      else assert.deepEqual(parsed.result.conflicts, review.conflicts);
      assert.equal(parseLegacy(stdout).status, issue === "too_large" ? "parsed" : "invalid_result");
    }

    const old = await previous.plan(op);
    assert.equal(old.questions[0].issue, "too_large");
    const answers = (d) => [{ id: d.questions[0].id, choice: "registry" }];
    const approved = await previous.resolve(old, answers(old));
    const current = await reader.resolve(draft, answers(draft));
    assert.equal(approved.status, "ready");
    assert.equal(current.status, "ready");
    if (issue === "too_complex") {
      assert.notEqual(saved.planId, preview.planId);
      const stale = run(native, "update", "--merge", "--yes", "--expect-plan", saved.planId);
      assert.notEqual(stale.status, 0);
      assert.match(stale.stderr + stale.stdout, /no longer matches --expect-plan/);
      assert.notEqual(draft.draftId, old.draftId);
      assert.notEqual(question.id, old.questions[0].id);
      assert.notEqual(current.ref.planId, approved.ref.planId);
      assert.deepEqual(await reader.resolve(old, answers(old)), { status: "stale" });
      assert.deepEqual(await writer.apply(approved.ref, deny), { status: "stale" });
    } else {
      assert.deepEqual(preview, saved);
      assert.deepEqual(draft, old);
      assert.deepEqual(current.ref, approved.ref);
    }
    assert.equal(await read("a.txt"), local);
    assert.equal(await read("regpick.lock.json"), before);
    const ref = issue === "too_large" ? approved.ref : current.ref;
    assert.equal((await writer.apply(ref, deny)).status, "applied");
    assert.equal(await read("a.txt"), incoming);
  });
}

test("v1 candidate failures preserve untracked coverage across the SDK upgrade", async (t) => {
  const { cwd, write } = project(t);
  const options = { cwd, offline: true };
  const input = { registry: "lib.json", candidate: "next.json" };
  const next = [{ name: "a", files: [{ target: "a.ts", content: "one" }] }];
  write(input.candidate, next);
  const old = await npm.createRegpick(options).planUpdate(input);
  assert.equal(old.status, "up_to_date");
  assert.equal(old.reason, "no_components");
  assert.equal(parseRegpickResult(JSON.stringify(old)).status, "parsed");
  const reader = sdk.openProject(options);
  const current = await reader.previewCandidate(input);
  assert.equal(current.error.code, "ValidationError");
  assert.deepEqual(current.error.details, { reason: "no_components" });
  const saved = JSON.stringify(current);
  assert.equal(parseRegpickResult(saved).status, "parsed");
  assert.equal(parseLegacy(saved).status, "invalid_result");
  const expected = npmReview.summarizeUpdate(old);
  assert.equal(expected.outcome, "untracked");
  assert.deepEqual(nativeReview.summarizeUpdate(old), expected);
  assert.deepEqual(nativeReview.summarizeUpdate(current), expected);
  assert.deepEqual(await readdir(cwd), [input.candidate]);
});

test("review v1 compares evidence without trusting extra fields, selecting flags or a project writer", (t) => {
  const { cwd } = project(t);
  const doctor = {
    schemaVersion: 1,
    command: "doctor",
    status: "ok",
    components: [{ name: "a", source: "registry.json", version: "1", files: [] }],
    issues: [],
    warnings: [],
  };
  const update = {
    schemaVersion: 1,
    command: "update",
    status: "up_to_date",
    reason: "no_updates",
    components: [],
    packages: { dependencies: [], devDependencies: [] },
    skipped: [],
    warnings: [],
    candidateId: "a".repeat(64),
    scope: { components: 1, registries: 1 },
    externalDependencies: [],
    provenance: [
      {
        component: "a",
        source: "registry.json",
        version: "1",
        adapter: "file",
        changed: false,
        plugins: [{ type: "source", apiVersion: 1, name: "read", version: "2", token: "private" }],
      },
    ],
  };
  for (const method of [
    "summarizeReadiness",
    "summarizeCandidate",
    "summarizeProject",
    "summarizeUpdate",
    "summarizeProvenance",
    "reviewProvenance",
  ]) {
    const report = nativeReview[method](update, doctor);
    assert.deepEqual(report, npmReview[method](update, doctor), method);
    assert.doesNotMatch(JSON.stringify(report), /private/);
  }
  assert.equal(nativeReview.summarizeReadiness(update, doctor).candidate.outcome, "current");
  function invalidRequest(input) {
    const response = spawnSync(native, ["--regpick-review-v1"], { cwd, encoding: "utf8", input });
    assert.equal(response.status, 0);
    assert.equal(JSON.parse(response.stdout).error.code, "ValidationError");
  }
  // An ambiguous trusted roster must not reach assessment. Invalid
  // observations in a valid roster keep their rows, tested separately.
  invalidRequest(
    '{"version":1,"request":{"method":"reviewTable","roster":[{"project":"App","project":"Other","owner":"Ops"}],"policy":{}}}',
  );
  for (const request of [
    { version: 2, request: { method: "summarizeUpdate", input: update } },
    { version: 1, request: { method: "apply" } },
    { version: 1, request: { method: "summarizeUpdate", input: update, cwd } },
    {
      version: 1,
      request: { method: "evaluateRelease", roster: [], candidate: null, options: {} },
    },
    {
      version: 1,
      request: { method: "reviewTable", roster: [], policy: { requireDoctor: false } },
    },
    {
      version: 1,
      request: { method: "evaluateRelease", roster: [], policy: { requireDoctor: true } },
    },
    { version: 1, request: { method: "evaluateReadiness", roster: [], policy: {} } },
  ]) {
    invalidRequest(JSON.stringify(request));
  }
});

test("release and readiness return the same decisions, approvals, statuses and Markdown as the npm SDK", () => {
  assert.deepEqual(Object.keys(nativeReview), Object.keys(npmReview));
  const id = "a".repeat(64),
    shared = "b".repeat(64),
    revision = "c".repeat(64);
  const other = "c".repeat(63) + "0";
  const healthy = { status: "ok", issues: 0, warnings: 1 };
  const counts = {
    components: 0,
    writes: 0,
    merges: 0,
    conflicts: 0,
    missingBases: 0,
    detached: 0,
    packages: 0,
    warnings: 0,
  };
  const first = { version: 1, outcome: "current", candidateId: null, ...counts };
  const second = { ...first, version: 2, scope: { components: 1, registries: 1 }, doctor: healthy };
  const third = (observed) => ({
    ...second,
    version: 3,
    scope: { components: 2, registries: 2 },
    candidateId: id,
    externalDependencies: [{ id: shared, revision: observed }],
  });
  const fourth = (observed) => ({
    version: 4,
    candidate: third(observed),
    bases: "ready",
    typecheck: "no_changes",
    provenance: { version: 1, plugins: [{ id: shared, revision: observed }] },
  });
  const row = (project, summary, profile) => ({
    project,
    summary,
    owner: "@team|<tag>\n" + project,
    profile,
  });
  const approval = {
    candidateId: id,
    projects: [{ project: "one", entries: [{ id: shared, revision }] }],
  };
  for (const [roster, target, options] of [
    [[], undefined, {}],
    [[row("old", first), row("new", second), row("missing")], undefined, {}],
    [
      [
        row("one", third(revision)),
        row("two", third(other)),
        row("foreign", third(revision), "v2"),
      ],
      id,
      { approval },
    ],
    [
      [
        row("one", third(revision)),
        row("two", { ...third(null), scope: { components: 1, registries: 1 } }),
      ],
      id,
      {},
    ],
  ]) {
    const expected = npmReview.evaluateRelease(roster, target, options);
    const policy = target === undefined ? options : { candidate: target, ...options };
    const actual = nativeReview.evaluateRelease(roster, policy);
    // The Rust SDK drops the constant flag and omits unavailable fields.
    const { requireDoctor, ...record } = expected;
    assert.equal(requireDoctor, true);
    assert.deepEqual(actual, JSON.parse(JSON.stringify(record)));
    assert.equal(nativeReview.renderMarkdown(actual), npmReview.renderMarkdown(expected));
    assert.deepEqual(
      nativeReview.reviewTable(roster, policy),
      npmReview.reviewTable(roster, target, options),
    );
  }
  const roster = [row("one", fourth(revision)), row("two", fourth(other)), row("no-data")];
  const expected = npmReview.evaluateReadiness(roster, id, { approval });
  const actual = nativeReview.evaluateReadiness(roster, { candidate: id, approval });
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)));
  for (const options of [{}, { maxRows: 1 }]) {
    assert.equal(
      nativeReview.renderReadinessMarkdown(actual, options),
      npmReview.renderReadinessMarkdown(expected, options),
    );
  }
});

test("unknown review inputs cannot replace evidence through JSON hooks or lost fields", () => {
  const healthy = {
    version: 2,
    outcome: "current",
    candidateId: null,
    components: 0,
    writes: 0,
    merges: 0,
    conflicts: 0,
    missingBases: 0,
    detached: 0,
    packages: 0,
    warnings: 0,
    doctor: { status: "ok", issues: 0, warnings: 0 },
  };
  let calls = 0;
  const forged = {
    toJSON() {
      calls++;
      return healthy;
    },
  };
  const cyclic = {};
  cyclic.ref = cyclic;
  const rows = [
    healthy,
    forged,
    cyclic,
    { ...healthy, candidateId: NaN },
    { ...healthy, externalDependencies: undefined },
  ].map((summary, i) => ({ project: String(i), owner: "review", summary }));
  const report = nativeReview.evaluateRelease(rows);
  assert.equal(report.passed, 1);
  assert.equal(report.total, rows.length);
  assert.equal(report.rows[0].ok, true);
  assert.equal(calls, 0);
  assert.equal(report.ok, false);
});

for (const portable of [false, true]) {
  for (const toRust of [false, true]) {
    const label =
      (toRust ? "0.99.1 to Rust" : "Rust to 0.99.1") + (portable ? " portable" : " private");
    test("round-trip v5 projects, approvals and originals from " + label, async (t) => {
      const { cwd, write } = project(t);
      const opts = { cwd, offline: true };
      const engines = [npm, sdk].map((api, i) => ({
        reader: api.openProject(opts),
        writer: (i ? nativeWriter : npmWriter)(opts),
      }));
      const [old, next] = toRust ? engines : engines.reverse();
      const registry = "ui.json";
      const file = (name) => readFile(join(cwd, name), "utf8");
      const lock = "regpick.lock.json";
      const publish = (version, content) =>
        write(registry, {
          items: [
            { name: "card", version, files: [{ target: "card.ts", content }] },
            { name: "tab", files: [{ target: "tab.ts", content: "same\n" }] },
          ],
        });
      const apply = async (engine, plan) => {
        assert.equal(plan.status, "ready", JSON.stringify(plan));
        const ref = JSON.parse(JSON.stringify(plan.ref));
        assert.deepEqual(await engine.writer.apply(ref, deny), {
          status: "applied",
          planId: plan.ref.planId,
          packages: "none",
        });
      };
      publish("1.0.0", "one\ntwo\nthree\n");
      await apply(
        old,
        await old.reader.plan({
          kind: "add",
          registry,
          components: ["card"],
          portable,
          saveBase: true,
        }),
      );
      write("tab.ts", "same\n");
      await apply(
        old,
        await next.reader.plan({ kind: "track", registry, components: ["tab"], portable }),
      );
      const state = JSON.parse(await file(lock));
      state.extension = { unknown: [null, 1, "preserve"] };
      state.components.tab.extra = true;
      write(lock, state);
      const before = await file(lock);
      const doctor = await next.reader.doctor({ bases: true });
      assert.equal(doctor.status, "ok", JSON.stringify(doctor));
      assert.deepEqual(doctor, await old.reader.doctor({ bases: true }));
      assert.equal(await file(lock), before);

      write("card.ts", "ONE\ntwo\nthree\n");
      publish("2.0.0", "one\ntwo\nTHREE\n");
      const update = { kind: "update", components: ["card"], merge: true, portable };
      const merged = await old.reader.plan(update);
      assert.deepEqual(merged, await next.reader.plan(update));
      await apply(next, merged);
      assert.equal(await file("card.ts"), "ONE\ntwo\nTHREE\n");
      const saved = JSON.parse(await file(lock));
      assert.deepEqual(saved.extension, state.extension);
      assert.deepEqual(saved.components.tab, state.components.tab);
      assert.deepEqual(await old.reader.status(), await next.reader.status());

      publish("3.0.0", "new\ntwo\nTHREE\n");
      const draft = await next.reader.plan(update);
      assert.equal(draft.status, "needs_decision", JSON.stringify(draft));
      const answer = { id: draft.questions[0].id, choice: portable ? "local" : "registry" };
      const resolved = await old.reader.resolve(draft, [answer]);
      assert.deepEqual(resolved, await next.reader.resolve(draft, [answer]));
      await apply(next, resolved);
      const content = (portable ? "ONE" : "new") + "\ntwo\nTHREE\n";
      assert.equal(await file("card.ts"), content);
      const remove = await next.reader.plan({ kind: "remove", components: ["card", "tab"] });
      await apply(old, remove);
      await assert.rejects(file("tab.ts"), { code: "ENOENT" });
      if (portable) assert.equal(await file("card.ts"), content);
      else await assert.rejects(file("card.ts"), { code: "ENOENT" });
      assert.deepEqual(JSON.parse(await file(lock)).extension, state.extension);
      assert.deepEqual(await old.reader.status(), await next.reader.status());
    });
  }
}
