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
