// Mutate only the disposable installed consumer. CLI and SDK must both
// refuse a missing, incompatible or damaged platform package before I/O.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { execa } from "execa";
import { target } from "../native/distribution.mjs";
import { sha256 } from "../src/platform.ts";

export async function testEngine(consumer, cli) {
  const pkg = join(consumer, "node_modules", target.name);
  const manifest = join(pkg, "package.json");
  const file = join(pkg, "bin", target.bin);
  const metadata = await readFile(manifest, "utf8");
  const cwd = join(consumer, "invalid engine");
  await mkdir(cwd);
  const catalog = JSON.stringify({ name: "tag", files: [{ target: "tag.ts", content: "one" }] });
  const registry = join(cwd, "catalog.json");
  await writeFile(registry, catalog);
  // Use a real approval so a JS fallback would have everything needed to write.
  const run = (source, input) =>
    execa(process.execPath, ["--input-type=module", "-e", source], { cwd, input });
  const ready = await run(`
    import { openProject } from "regpick";
    const request = { kind: "add", registry: "catalog.json", components: ["tag"] };
    console.log(JSON.stringify(await openProject({ offline: true }).plan(request)));
  `);
  const plan = JSON.parse(ready.stdout);
  assert.equal(plan.status, "ready");
  const check = async (reason) => {
    const { stdout, exitCode } = await execa(cli, ["init", "--yes", "--json"], {
      cwd,
      reject: false,
    });
    assert.equal(exitCode, 1);
    const failure = JSON.parse(stdout);
    assert.equal(failure.schemaVersion, 1);
    assert.equal(failure.status, "error");
    assert.equal(failure.error.code, "RuntimeError");
    assert.match(failure.error.message, reason);
    assert.ok(failure.error.message.includes(target.name));
    await run(
      `
      import { createRegpick, openProject, defineConfig } from "regpick";
      import { openWriter } from "regpick/write";
      import { evaluateRelease } from "regpick/review";
      import { defineTransform, testTransform } from "regpick/plugin";
      import { parseRegpickResult } from "regpick/result";
      import assert from "node:assert/strict";
      import { text } from "node:stream/consumers";
      const { failure, ref } = JSON.parse(await text(process.stdin));
      const options = { offline: true };
      assert.deepEqual(defineConfig({}), {});
      assert.equal(parseRegpickResult(JSON.stringify(failure)).status, "parsed");
      assert.deepEqual(await createRegpick(options).status(), failure);
      const reader = openProject(options);
      assert.deepEqual(await reader.status(), failure);
      assert.deepEqual(await reader.plan(ref.request), failure);
      const receipt = await openWriter(options).apply(ref, { project: true, packages: "deny" });
      assert.deepEqual(receipt, failure);
      const error = { message: failure.error.message };
      assert.throws(() => evaluateRelease([{ project: "app", owner: "team" }]), error);
      let calls = 0;
      const plugin = defineTransform({
        name: "identity", version: "1", transform() { calls++; return null; }
      });
      const input = { component: "tag", path: "tag.ts", content: "one" };
      await assert.rejects(testTransform(plugin, input), error);
      assert.equal(calls, 0);
    `,
      JSON.stringify({ failure, ref: plan.ref }),
    );
    assert.deepEqual(await readdir(cwd), ["catalog.json"]);
    assert.equal(await readFile(registry, "utf8"), catalog);
  };
  await rename(pkg, pkg + ".absent");
  try {
    await check(/optional dependencies/);
  } finally {
    await rename(pkg + ".absent", pkg);
  }
  try {
    for (const change of [
      { version: "0.0.0" },
      { regpickNative: 2 },
      { cpu: ["other"] },
      { sha256: "0".repeat(64) },
    ]) {
      await writeFile(manifest, JSON.stringify({ ...JSON.parse(metadata), ...change }));
      await check(/incompatible/);
    }
  } finally {
    await writeFile(manifest, metadata);
  }
  await rename(file, file + ".original");
  try {
    await writeFile(file, "damaged", { mode: 0o755 });
    await check(/incompatible/);
    // Even a matched digest must not let a non-native payload reach spawn.
    await writeFile(manifest, JSON.stringify({ ...JSON.parse(metadata), sha256: sha256(file) }));
    await check(/incompatible/);
  } finally {
    await writeFile(manifest, metadata);
    await rename(file + ".original", file);
  }
  await run(
    `
      import { openWriter } from "regpick/write";
      import { text } from "node:stream/consumers";
      import assert from "node:assert/strict";
      const ref = JSON.parse(await text(process.stdin));
      const writer = openWriter({ offline: true });
      assert.equal((await writer.apply(ref, { project: true, packages: "deny" })).status, "applied");
    `,
    JSON.stringify(plan.ref),
  );
  assert.equal(await readFile(join(cwd, "tag.ts"), "utf8"), "one");
  console.log(
    "Verified CLI, SDK reads and writes, review and plugins require a valid native package.",
  );
}

// A direct binary can run project operations without a JS installation.
// Only an explicit JS extension should require the npm launcher.
export async function testStandalone(root, file) {
  const cwd = join(root, "standalone project");
  await mkdir(cwd);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"),
  );
  env.PATH = join(root, "no-executables");
  const run = (...args) => execa(file, args, { cwd, env, extendEnv: false });
  assert.equal(JSON.parse((await run("status", "--json")).stdout).status, "ok");
  assert.match((await run("demo")).stdout, /Demo cleaned up/);
  const path = join(cwd, "tag.ts");
  const publish = (content) =>
    writeFile(
      join(cwd, "catalog.json"),
      JSON.stringify({
        name: "tag",
        files: [{ target: "tag.ts", content }],
      }),
    );
  await publish("one");
  await run("add", "catalog.json", "tag", "--yes", "--offline");
  assert.equal(await readFile(path, "utf8"), "one");
  await publish("two");
  const plan = JSON.parse((await run("update", "tag", "--offline", "--diff", "--json")).stdout);
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(path, "utf8"), "one");
  await run("update", "tag", "--offline", "--expect-plan", plan.planId, "--yes");
  assert.equal(await readFile(path, "utf8"), "two");
  await run("remove", "tag", "--yes");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  await writeFile(join(cwd, "regpick.config.mjs"), "export default {}");
  await assert.rejects(
    run("add", "catalog.json", "tag", "--offline", "--diff", "--json"),
    (error) => {
      assert.equal(error.exitCode, 1);
      const result = JSON.parse(error.stdout);
      assert.equal(result.error.code, "ConfigError");
      assert.match(result.error.message, /JavaScript adapter/);
      return true;
    },
  );
  assert.deepEqual((await readdir(cwd)).sort(), [
    "catalog.json",
    "regpick.config.mjs",
    "regpick.lock.json",
  ]);
  console.log(
    "Verified Node-free demo, add, reviewed update, remove and JS extension diagnostics.",
  );
}

// Send the signal only to the installed JS entry point. Its Rust child must
// stop the request and relinquish its lock before the launcher exits.
export async function testSignal(root, cli) {
  if (process.platform === "win32") return;
  const cwd = join(root, "cancel project");
  await mkdir(cwd);
  let child;
  const server = createServer(() => child.kill("SIGTERM"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/registry.json";
    child = execa(cli, ["add", url, "--all", "--yes"], { cwd, reject: false, timeout: 15000 });
    const result = await child;
    assert.equal(result.exitCode, 1, result.stderr);
    assert.equal(result.signal, undefined);
    assert.match(result.stderr, /Operation cancelled/);
    assert.deepEqual(await readdir(cwd), []);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
