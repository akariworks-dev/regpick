// Exercise a real first install of a packed CLI in disposable projects.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { delimiter, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { nodeWriter } from "./node-writer.mjs";

assert(process.argv[2], "Usage: node verification/first-install.mjs TOOLS [npm pnpm yarn bun]");
const managers = new Set(process.argv.slice(3));
if (!managers.size) managers.add("npm");
const lockfiles = {
  npm: "package-lock.json",
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
  bun: "bun.lock",
};
for (const name of managers) assert(Object.hasOwn(lockfiles, name), name);
const tools = await realpath(process.argv[2]);
const bin = await realpath(join(tools, "node_modules/regpick/bin/regpick.js"));
const writer = await nodeWriter(tools);
const fixture = new URL("../examples/resource-plugin/", import.meta.url);
const button = `export const Button = () => (
  <button style={{ minHeight: 40 }}>
    <span>
      Save
    </span>
  </button>
);
`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hash = sha(button);
const base = ".regpick/bases/" + hash;
const lock = "regpick.lock.json";
const journal = ".regpick-journal.json";
const add = ["add", "./registry.json", "button", "card", "--portable", "--offline", "--yes"];
const stages = [
  ["write_journal", "write_journal"],
  ["button.tsx", "write_journal"],
  ["theme.css", "write_journal"],
  ["tokens.json", "write_journal"],
  ["commit_files", "commit_files"],
  [lock, "commit_files"],
  ["commit_lockfile", "commit_lockfile"],
];

// Collect every project file, including leftover locks and temporary names.
async function snapshot(cwd) {
  const files = {};
  for (const item of await readdir(cwd, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue;
    assert(item.isFile(), item.name);
    const file = join(item.parentPath, item.name);
    files[relative(cwd, file).split(sep).join("/")] = await readFile(file, "utf8");
  }
  return files;
}

const root = await mkdtemp(join(tools, "first install "));
const tmp = join(root, "backups");
const preload = join(root, "stop.mjs");
const managerPreload = new URL("./interrupt-manager.mjs", import.meta.url).href;

function run(cwd, args, code = 0, env = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    timeout: 30000,
    encoding: "utf8",
    env: {
      ...process.env,
      CI: "1",
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      REGPICK_CACHE_DIR: join(tmp, "cache"),
      npm_config_offline: "true",
      npm_config_ignore_scripts: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      npm_config_cache: join(tmp, "npm"),
      YARN_OFFLINE: "true",
      YARN_IGNORE_SCRIPTS: "true",
      YARN_CACHE_FOLDER: join(tmp, "yarn"),
      BUN_INSTALL_CACHE_DIR: join(tmp, "bun"),
      ...env,
    },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, code, cwd + "\n" + result.stderr + result.stdout);
  return result;
}

async function failInstall(cwd, packageManager, args, stage) {
  const command = [bin, ...args, "--yes"];
  const env = {};
  if (stage !== "malformed") {
    env.REGPICK_TEST_INTERRUPT = stage;
    // Observe the child from the CLI during a transfer. For Node managers
    // the other two interruptions happen inside the manager itself.
    if (stage === "fetch" && writer !== bin) {
      // Only the disposable project sees this PATH. Use the actual installed
      // Rust CLI for both the interrupted operation and subsequent recovery.
      const dir = await mkdtemp(join(tmp, "manager-"));
      const observer = new URL("./native-manager.mjs", import.meta.url).href;
      await writeFile(
        join(dir, packageManager),
        "#!/usr/bin/env node\nimport(" + JSON.stringify(observer) + ");\n",
        { mode: 0o700 },
      );
      env.PATH = dir + delimiter + process.env.PATH;
    } else if (stage === "fetch") command.unshift("--import", managerPreload);
    else env.NODE_OPTIONS = "--import=" + managerPreload;
  }
  const { stderr } = run(cwd, command, 1, env);
  const start = stderr.indexOf("[InstallError] Failed to execute " + packageManager);
  assert.notEqual(start, -1, stderr);
  const message = stderr.slice(start);
  if (stage === "fetch") assert.match(message, /SIGKILL/);
  assert.match(message, /regpick\.lock\.json/);
  assert.match(message, /\.regpick-journal\.json/);
  assert.match(message, /regpick doctor/);
  assert.doesNotMatch(message, /SubprocessError|file:\.\/dev/);
}

// Each check gets a fresh Node process so module caching cannot hide
// a missing installation.
function checkImports(cwd, expectMissing = false) {
  const probe = `
    const assert = require("node:assert/strict");
    assert.equal(require("test-runtime"), "runtime");
    if (process.argv[1] === "missing") {
      assert.throws(() => require("test-dev"), { code: "MODULE_NOT_FOUND" });
    } else {
      assert.equal(require("test-dev"), "dev");
    }
  `;
  run(cwd, ["-e", probe, expectMissing ? "missing" : "installed"]);
}

// In the read case the dependency arrives with a reviewed update. The
// manager must run only after Regpick has saved the merged component.
async function prepareUpdate(cwd, registry, args) {
  const [item] = registry.items;
  const [source] = item.files;
  const prior = source.content.replace("minHeight: 40", "minHeight: 36");
  const first = { ...item, devDependencies: [], files: [{ ...source, content: prior }] };
  const path = join(cwd, "registry.json");
  await writeFile(path, JSON.stringify({ items: [first] }));
  run(cwd, [bin, ...args, "--yes"]);
  await writeFile(join(cwd, source.target), prior.replace("Save", "Zapisz"));
  await writeFile(path, JSON.stringify(registry));
  const update = ["update", "button", "--merge"];
  const view = JSON.parse(run(cwd, [bin, ...update, "--diff", "--json"]).stdout);
  assert.match(view.planId, /^[0-9a-f]{64}$/);
  assert.equal(view.components[0].files.details[0].action, "merge");
  assert.deepEqual(view.packages, { dependencies: [], devDependencies: ["file:./dev"] });
  return [...update, "--expect-plan", view.planId];
}

// The runtime install succeeds. Only the development install fails.
async function partialInstall(packageManager, stage) {
  const cwd = join(root, stage + "-" + packageManager);
  const file = (name) => join(cwd, name);
  const read = (name) => readFile(file(name), "utf8");
  const json = (name, data) => writeFile(file(name), JSON.stringify(data));
  const cli = (args, code, env) => run(cwd, [bin, ...args], code, env).stdout;
  const doctor = (code) => JSON.parse(cli(["doctor", "--json"], code));
  const target = "src/button.tsx";
  const local = button.replace("Save", "Zapisz");
  const args = ["add", "./registry.json", "button", "--portable"];
  await mkdir(file("runtime"), { recursive: true });
  await mkdir(file("dev"));
  await json("package.json", { name: "fixture", private: true, version: "1.0.0" });
  await json("regpick.config.json", { install: { packageManager } });
  await json("runtime/package.json", { name: "test-runtime", version: "1.0.0" });
  const dev = { name: "test-dev", version: "1.0.0" };
  await writeFile(file("dev/package.json"), stage === "malformed" ? "{" : JSON.stringify(dev));
  for (const name of ["runtime", "dev"]) {
    await writeFile(file(name + "/index.js"), 'module.exports = "' + name + '";\n');
  }
  const registry = {
    items: [
      {
        name: "button",
        files: [{ path: "button.tsx", target, content: button }],
        dependencies: ["test-runtime@file:./runtime"],
        devDependencies: ["file:./dev"],
      },
    ],
  };
  const updating = stage === "read";
  if (!updating) await json("registry.json", registry);
  const command = updating ? await prepareUpdate(cwd, registry, args) : args;
  await failInstall(cwd, packageManager, command, stage);
  if (stage !== "malformed") assert.equal(await read("interrupted"), stage);
  assert(!(await readdir(cwd)).includes(".regpick-lock"));
  const pending = await read(journal);
  const record = JSON.parse(pending);
  assert.equal(record.command, command[0]);
  assert.equal(record.lastCompletedStep, "commit_lockfile");
  assert.equal(record.installDependencies, true);
  assert.equal(sha(await read(lock)), record.lockfileAfterHash);
  assert.equal(await read(target), updating ? local : button);
  assert.equal(await read(base), button);
  assert.equal(
    JSON.parse(await read("node_modules/test-runtime/package.json")).name,
    "test-runtime",
  );
  if (!updating) await writeFile(file(target), local);
  const managerLock = lockfiles[packageManager];
  assert.match(await read(managerLock), /test-runtime/);
  const manifests = ["package.json", managerLock, "regpick.config.json"];
  const files = () => Promise.all([target, base, lock, ...manifests].map(read));
  const saved = await files();
  const missing = stage !== "exit";
  checkImports(cwd, missing);
  assert.deepEqual(
    doctor(1)
      .issues.map((i) => i.code)
      .sort(),
    missing ? ["missing_package", "pending_operation"] : ["pending_operation"],
  );
  if (updating) {
    const refused = run(cwd, [bin, ...command, "--yes"], 1);
    assert.match(refused.stderr, /pending operation/i);
  }
  assert.equal(await read(journal), pending);
  assert.deepEqual(await files(), saved);
  assert.match(cli(["init", "--yes"]), /Dependency installation may be incomplete/);
  await assert.rejects(read(journal), { code: "ENOENT" });
  assert.deepEqual(
    doctor(missing ? 1 : 0).issues,
    missing ? [{ code: "missing_package", spec: "file:./dev" }] : [],
  );
  assert.deepEqual(await files(), saved);

  if (updating) {
    // The registry revision is current even though the package is missing.
    const fresh = JSON.parse(cli(["update", "button", "--merge", "--diff", "--json"]));
    assert.equal(fresh.status, "up_to_date");
    const refused = run(cwd, [bin, ...command, "--yes"], 1);
    assert.match(refused.stderr, /no longer matches --expect-plan/);
    assert.deepEqual(await files(), saved);
  }
  if (stage === "malformed" || stage === "fetch") await json("dev/package.json", dev);
  const retry = JSON.parse(cli([...args, "--dry-run", "--json"]));
  assert.deepEqual(retry.packages, {
    dependencies: [],
    devDependencies: missing ? ["file:./dev"] : [],
  });
  assert.deepEqual(retry.components[0].files.details, [{ action: "preserve", path: target }]);
  assert.deepEqual(await files(), saved);
  if (missing) cli([...args, "--yes"]);
  assert.equal(doctor(0).status, "ok");
  assert.equal(await read(target), local);
  assert.equal(await read(base), button);
  assert.equal(JSON.parse(await read(lock)).components.button.files[0].hash, hash);
  assert.match(await read(managerLock), /test-dev/);
  await assert.rejects(read(journal), { code: "ENOENT" });
  for (const dep of ["test-runtime", "test-dev"]) {
    assert.equal(JSON.parse(await read("node_modules/" + dep + "/package.json")).name, dep);
  }
  if (!missing) {
    // A separate control. The manager itself installed both packages before exit.
    await rename(file("node_modules/test-dev"), file("held-dev"));
    assert.equal(doctor(0).status, "ok");
    checkImports(cwd, true);
    await rename(file("held-dev"), file("node_modules/test-dev"));
  }
  checkImports(cwd);

  // A fresh cache forces the next merge to use the project's portable original.
  const upstream = button.replace("minHeight: 40", "minHeight: 44");
  registry.items[0].files[0].content = upstream;
  await json("registry.json", registry);
  const update = ["update", "button", "--merge", "--offline"];
  const fresh = { REGPICK_CACHE_DIR: join(tmp, "fresh-" + stage + "-" + packageManager) };
  const before = await files();
  const installed = await Promise.all(manifests.map(read));
  const view = JSON.parse(cli([...update, "--diff", "--json"], 0, fresh));
  assert.match(view.planId, /^[0-9a-f]{64}$/);
  assert.equal(view.components[0].files.details[0].action, "merge");
  assert.deepEqual(view.packages, { dependencies: [], devDependencies: [] });
  assert.deepEqual(await files(), before);
  cli([...update, "--yes", "--expect-plan", view.planId], 0, fresh);
  assert.equal(await read(target), upstream.replace("Save", "Zapisz"));
  assert.equal(await read(base), button);
  assert.equal(await read(".regpick/bases/" + sha(upstream)), upstream);
  assert.equal(JSON.parse(await read(lock)).components.button.files[0].hash, sha(upstream));
  assert.deepEqual(await Promise.all(manifests.map(read)), installed);
  await assert.rejects(read(journal), { code: "ENOENT" });
  console.log(
    `Verified ${packageManager} ${command[0]} recovery (${stage}), imports and the next button merge.`,
  );
}

try {
  await mkdir(tmp);
  await writeFile(
    preload,
    `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    for (const method of ["link", "rename"]) {
      const publish = fs[method];
      fs[method] = async (from, to) => {
        await publish(from, to);
        const file = basename(to);
        const step = file === "${journal}"
          ? JSON.parse(await fs.readFile(to, "utf8")).lastCompletedStep
          : file;
        if (step === process.env.STOP_AFTER) process.exit(86);
      };
    }
    syncBuiltinESMExports();
  `,
  );

  for (const [stop, marker] of stages) {
    const cwd = join(root, stop);
    await cp(fixture, cwd, { recursive: true });
    const registry = JSON.parse(await readFile(join(cwd, "registry.json"), "utf8"));
    registry.items[0].files.push({ path: "button.tsx", target: "src/button.tsx", content: button });
    await writeFile(join(cwd, "registry.json"), JSON.stringify(registry));
    // Preserve user formatting as well as local values through rollback.
    await writeFile(join(cwd, "theme.css"), ":root {\r\n  --spacing: 6px;\r\n}\r\n");
    await writeFile(join(cwd, "tokens.json"), '{"theme":{"spacing": 6.00}}\r\n');
    const before = await snapshot(cwd);
    run(cwd, ["--import", pathToFileURL(preload).href, writer, ...add], 86, { STOP_AFTER: stop });
    const pending = await snapshot(cwd);
    const record = JSON.parse(pending[journal]);
    assert.equal(record.lastCompletedStep, marker);
    assert.equal(record.lockfileWasAbsent, true);
    assert.equal(record.installDependencies, false);
    assert.equal(pending[base], button);
    assert.equal(lock in pending, stop === lock || marker === "commit_lockfile");
    if (lock in pending) assert.equal(sha(pending[lock]), record.lockfileAfterHash);
    if (stop === "button.tsx" || marker !== "write_journal")
      assert.equal(pending["src/button.tsx"], button);
    if (stop === "theme.css" || marker !== "write_journal")
      assert.match(pending["theme.css"], /--radius: 8px;/);
    if (stop === "tokens.json" || marker !== "write_journal")
      assert.equal(JSON.parse(pending["tokens.json"]).theme.radius, 8);
    const backups = async () => (await readdir(tmp)).filter((name) => name.endsWith(".bak"));
    assert.equal((await backups()).length, stop === "write_journal" ? 0 : 2);

    // init recovers in place and leaves an existing config alone.
    run(cwd, [bin, "init", "--yes"]);
    const recovered = await snapshot(cwd);
    assert.deepEqual(await backups(), []);
    assert(!(await readdir(cwd)).includes(".regpick-lock"));
    if (marker === "commit_lockfile") {
      // The durable marker commits the install. Only cleanup remains.
      assert.deepEqual(recovered, {
        ...before,
        [base]: button,
        "src/button.tsx": button,
        "theme.css": pending["theme.css"],
        "tokens.json": pending["tokens.json"],
        [lock]: pending[lock],
      });
    } else {
      // Portable originals precede the journal. Nothing else should survive.
      assert.deepEqual(recovered, { ...before, [base]: button });
      if (stop !== lock) continue;
      run(cwd, [bin, "init", "--yes"]);
      assert.deepEqual(await snapshot(cwd), recovered);
      run(cwd, [bin, ...add]);
    }

    const installed = await snapshot(cwd);
    assert.equal(installed["src/button.tsx"], button);
    assert.equal(installed[base], button);
    assert.deepEqual(JSON.parse(installed["tokens.json"]).theme, { spacing: 6, radius: 8 });
    assert.match(installed["theme.css"], /--spacing: 6px;/);
    assert.match(installed["theme.css"], /--radius: 8px;/);
    const state = JSON.parse(installed[lock]);
    assert.equal(state.lockfileVersion, 5);
    assert.deepEqual(Object.keys(state.components).sort(), ["button", "card"]);
    assert.equal(state.components.button.portableBases, true);
    assert.equal(state.components.button.files[0].hash, hash);
    for (const name of ["button", "card"]) {
      assert.equal(state.components[name].cssVariables[0].value, "8px");
      assert.equal(state.components[name].jsonProperties[0].value, 8);
    }
    run(cwd, [bin, "update", "--offline", "--check"]);
    assert.deepEqual(await snapshot(cwd), installed);
  }
  console.log(
    "Verified first install across seven interruption points, rollback, cleanup and retry.",
  );
  for (const manager of managers) {
    await partialInstall(manager, "malformed");
    if (process.platform !== "win32") await partialInstall(manager, "fetch");
    if (manager === "bun") continue;
    await partialInstall(manager, "read");
    await partialInstall(manager, "exit");
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
