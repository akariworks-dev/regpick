// A v5 application created with the published 0.97.0 CLI, the resource-plugin
// example and a portable button. Only the installed candidate runs in this test.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { execa } from "execa";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const base = (value) => ".regpick/bases/" + hash(value);
const target = "src/button.tsx";
const lock = "regpick.lock.json";
const journal = ".regpick-journal.json";

export async function testUpgrade(consumer) {
  const cwd = join(consumer, "upgrade");
  const tmp = join(consumer, "upgrade backups");
  const bin = join(consumer, "node_modules/regpick/bin/regpick.js");
  const options = {
    cwd,
    timeout: 30000,
    env: { CI: "1", TMPDIR: tmp, TMP: tmp, TEMP: tmp, REGPICK_CACHE_DIR: join(tmp, "cache") },
  };
  const cli = (...args) => execa(process.execPath, [bin, ...args], options);
  const read = (file) => readFile(join(cwd, file), "utf8");
  const write = (file, value) => writeFile(join(cwd, file), value);
  const snapshot = async () => {
    const files = {};
    for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      files[relative(cwd, path).split(sep).join("/")] = await readFile(path);
    }
    return files;
  };
  const project = JSON.parse(await readFile("src/__tests__/fixtures/upgrade-0.97.0.json", "utf8"));
  const { button } = project;
  const local = button.replace("px-3", "px-5");
  const upstream = button.replace("minHeight: 40", "minHeight: 44");
  const merged = upstream.replace("px-3", "px-5");
  const originalLock = JSON.stringify(project.lock, null, 2);
  assert.equal(project.lock.components.button.files[0].hash, hash(button));
  await cp("examples/resource-plugin", cwd, { recursive: true });
  await mkdir(tmp);
  await mkdir(join(cwd, "src"));
  await mkdir(join(cwd, ".regpick/bases"), { recursive: true });
  await write(base(button), button);
  await write(target, local);
  await write("theme.css", project.css.replace("4px", "6px"));
  await write("tokens.json", project.tokens.replace('"spacing": 4', '"spacing": 6'));
  const registry = JSON.parse(await read("registry.json"));
  registry.items[0].files.push({ path: "button.tsx", target, content: upstream });
  for (const item of registry.items) item.resources[0].value = 12;
  await write("registry.json", JSON.stringify(registry));

  const update = ["update", "--offline", "--merge"];
  for (const version of [1, 2, 3, 4]) {
    // Isolate the version check while keeping all other records valid.
    await write(lock, JSON.stringify({ ...project.lock, lockfileVersion: version }));
    const before = await snapshot();
    await assert.rejects(
      cli(...update, "--yes"),
      new RegExp("Unsupported lockfile version " + version),
    );
    assert.deepEqual(await snapshot(), before);
  }
  await write(lock, originalLock);
  const initial = await snapshot();
  const preview = async () => {
    const view = JSON.parse((await cli(...update, "--diff", "--json")).stdout);
    assert.match(view.planId, /^[0-9a-f]{64}$/);
    assert.deepEqual(
      view.components.flatMap((c) => c.files.details.map((file) => [file.path, file.action])),
      [[target, "merge"]],
    );
    for (const changes of [view.cssVariables, view.jsonProperties]) {
      assert.equal(changes.length, 1);
      assert.equal(changes[0].action, "replace");
      assert.deepEqual(changes[0].owners, ["button", "card"]);
    }
    assert.deepEqual(view.packages, { dependencies: [], devDependencies: [] });
    return [...update, "--yes", "--expect-plan", view.planId];
  };
  const approved = await preview();
  assert.deepEqual(await snapshot(), initial);

  // Stop just after the lockfile replacement but before its journal marker.
  const stop = join(tmp, "interrupt.mjs");
  await writeFile(
    stop,
    `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (basename(to) === "regpick.lock.json") process.exit(86);
    };
    syncBuiltinESMExports();
  `,
  );
  // The preload intercepts Node's fs.rename. In a native package, have
  // the bundled JS writer apply the Rust preview at this one boundary.
  // Recovery, retry and all other calls still exercise the installed CLI.
  const pkg = JSON.parse(
    await readFile(join(consumer, "node_modules/regpick/package.json"), "utf8"),
  );
  const writer =
    pkg.regpickNative === 1 ? join(consumer, "node_modules/regpick/dist/index.mjs") : bin;
  const interrupted = await execa(
    process.execPath,
    ["--import", pathToFileURL(stop).href, writer, ...approved],
    {
      ...options,
      reject: false,
    },
  );
  assert.equal(interrupted.exitCode, 86, interrupted.stderr);
  const pending = await read(journal);
  assert.equal(JSON.parse(pending).lastCompletedStep, "commit_files");
  assert.equal(await read(target), merged);
  assert.deepEqual(JSON.parse(await read("tokens.json")).theme, { spacing: 6, radius: 12 });
  assert.match(await read("theme.css"), /--radius: 12px;/);
  assert.equal(JSON.parse(await read(lock)).components.button.files[0].hash, hash(upstream));
  assert.equal(await read(base(upstream)), upstream);

  // A reviewed write cannot double as recovery. Use the existing config so
  // init performs recovery and skips creation of any configuration file.
  await assert.rejects(cli(...approved), /pending operation/i);
  assert.equal(await read(journal), pending);
  assert.equal(await read(target), merged);
  await cli("init", "--yes");
  assert.deepEqual(
    (await readdir(tmp)).filter((name) => name.endsWith(".bak")),
    [],
  );
  // Both content-addressed originals remain independently usable. Only
  // the old one is referenced by the byte-for-byte restored lockfile.
  const restored = { ...initial, [base(upstream)]: Buffer.from(upstream) };
  assert.deepEqual(await snapshot(), restored);
  const retry = await preview();
  assert.deepEqual(await snapshot(), restored);
  await cli(...retry);
  assert.equal(await read(target), merged);
  assert.equal(await read(base(button)), button);
  assert.equal(await read(base(upstream)), upstream);
  assert.equal(JSON.parse(await read(lock)).components.button.files[0].hash, hash(upstream));
  await cli(...update, "--check");
  await cli("remove", "card", "--yes");
  assert.deepEqual(JSON.parse(await read("tokens.json")).theme, { spacing: 6, radius: 12 });
  assert.match(await read("theme.css"), /--radius: 12px;/);
  await cli("remove", "button", "--yes");
  assert.equal(await read(target), merged);
  assert.deepEqual(JSON.parse(await read("tokens.json")).theme, { spacing: 6 });
  assert.doesNotMatch(await read("theme.css"), /--radius/);
  assert.match(await read("theme.css"), /--spacing: 6px;/);
  const empty = JSON.parse(await read(lock));
  assert.equal(empty.lockfileVersion, 5);
  assert.deepEqual(empty.components, {});
  console.log(
    "Verified v1–v4 rejection, v5 rollback, local edits, shared ownership and originals.",
  );
}
