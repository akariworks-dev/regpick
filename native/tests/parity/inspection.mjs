import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { native, project, hash } from "./project.mjs";

test("doctor checks retained requirements and reports cycles, conflicts and links together", (t) => {
  const { write, compare, run } = project(t);
  const record = (name, deps, packages) => ({
    name,
    source: "./lib",
    installedAt: "today",
    files: [],
    registryDependencies: deps,
    dependencies: packages,
  });
  const components = {
    first: record(
      "a",
      ["b", "missing"],
      ["react@^18 || ^19", "pkg@workspace:*", "local", "combo@1 || 2", "util@>=1 <4"],
    ),
    second: record("b", ["a"], ["react@~18.3", "combo@2 || 3", "util@>=2 <5"]),
    third: record("c", [], ["combo@1 || 3", "file:../folder", "ui@^1.0.0"]),
  };
  write("regpick.lock.json", { lockfileVersion: 5, components });
  write("package.json", {
    dependencies: { pkg: "^1.0.0", local: "*", ui: "1.2.0", external: "file:../folder" },
    optionalDependencies: { ui: "2" },
  });
  write("regpick.config.mjs", "throw new Error('must not evaluate configuration')");
  const result = run(native, "doctor", "--json");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).warnings.length, 1);
  compare("doctor");
  compare("status");
});

test("removing an owned package.json checks only declarations actually lost", (t) => {
  const { write, compare } = project(t);
  const packageText = JSON.stringify({ dependencies: { lib: "^1" } });
  write("package.json", packageText);
  const owner = {
    name: "manifest",
    installedAt: "x",
    files: [{ path: "package.json", hash: hash(packageText) }],
    source: "./ui",
    registryDependencies: [],
  };
  for (const dep of ["lib", "unrelated"]) {
    write("regpick.lock.json", {
      lockfileVersion: 5,
      components: {
        manifest: owner,
        child: { ...owner, name: "child", files: [], dependencies: [dep] },
      },
    });
    compare("remove", "manifest", "--dry-run");
  }
});

test("doctor --bases distinguishes portable files, HEAD and working tree", (t) => {
  const { write, cwd, run, compare } = project(t);
  const content = "export default 1;\n";
  const base = ".regpick/bases/" + hash(content);
  const files = [
    { path: "a.ts", hash: hash(content) },
    { path: "b.ts", hash: hash(content) },
  ];
  write("regpick.lock.json", {
    lockfileVersion: 5,
    components: {
      a: {
        name: "a",
        source: "./lib",
        installedAt: "today",
        files,
        portableBases: true,
        registryDependencies: [],
      },
    },
  });
  write("a.ts", "local");
  write("b.ts", content);
  compare("doctor");
  compare("doctor", "--bases");
  mkdirSync(join(cwd, ".regpick", "bases"), { recursive: true });
  write(base, content);
  const git = (...args) => {
    const cmd = run(
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    );
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "fixture");
  compare("doctor", "--bases");
  assert.equal(
    JSON.parse(run(native, "doctor", "--bases", "--json").stdout).mergeBases.ready,
    true,
  );
  write(base, "tampered");
  compare("doctor", "--bases");
  compare("doctor");
  compare("status");
  assert.equal(readFileSync(join(cwd, base), "utf8"), "tampered");
});

test("terminal verdicts explain completed checks and keep JSON free of guidance", (t) => {
  const { write, run, compare } = project(t);
  const pkg = (version) => ({
    name: "tile",
    version,
    dependencies: ["react@^18"],
    files: [{ path: "tile.ts", target: "tile.ts", content: "from tile " + version }],
  });
  write("lib.json", pkg("1.0.0"));
  const installed = run(native, "add", "lib.json", "tile", "--no-install", "--yes");
  assert.equal(installed.status, 0, installed.stderr);
  const doctor = run(native, "doctor");
  assert.equal(doctor.status, 1);
  assert.match(doctor.stderr, /Found 1 project issue\./);
  assert.match(doctor.stdout, /Undeclared package in package.json: react@\^18/);
  write("package.json", { dependencies: { react: "17" } });
  compare("doctor");
  assert.match(run(native, "doctor").stdout, /No compatible version found for react/);
  write("package.json", { dependencies: { react: "18" } });
  assert.match(run(native, "doctor").stdout, /Project checks passed\./);
  write("lib.json", pkg("2.0.0"));
  compare("update", "--check");
  const update = run(native, "update", "--check");
  assert.equal(update.status, 1);
  assert.match(update.stderr, /Updates available for 1 component\. Review update --diff/);
  write("lib.json", { ...pkg("3.0.0"), registryDependencies: [""] });
  const validate = run(native, "validate", "lib.json");
  assert.equal(validate.status, 1);
  assert.match(validate.stdout, /Missing registry dependency: ""/);
  assert.match(validate.stderr, /Found 1 registry issue\./);
  write("lib.json", { ...pkg("4.0.0"), name: "\x1b[34mbutton\x1b[0m\x07" });
  const list = run(native, "list", "lib.json");
  assert.match(list.stdout, /Registry loaded \(1 item\)\n- button \[registry:file\]/);
  compare("list", "lib.json");
});
test("doctor checks split UTF-8 characters and invalid or damaged originals", (t) => {
  const { write, cwd, run, compare } = project(t);
  const prefix = "A".repeat(32 * 1024 - 1);
  mkdirSync(join(cwd, ".regpick", "bases"), { recursive: true });
  const files = [];
  for (const [label, original] of [
    ["valid", prefix + "🍂"],
    ["truncated", Buffer.concat([Buffer.from(prefix), Buffer.from([0xf0, 0x9f])])],
    ["invalid", Buffer.concat([Buffer.from(prefix), Buffer.from([0xc3, 0x20])])],
    ["edited", prefix + "ok"],
  ]) {
    const path = label + ".txt";
    write(path, "local");
    write(".regpick/bases/" + hash(original), label === "edited" ? prefix + "no" : original);
    files.push({ path, hash: hash(original) });
  }
  write("regpick.lock.json", {
    lockfileVersion: 5,
    components: {
      a: { name: "a", source: "lib.json", installedAt: "today", files, portableBases: true },
    },
  });
  compare("doctor", "--bases");
  const report = JSON.parse(run(native, "doctor", "--bases", "--json").stdout);
  assert.deepEqual(
    report.components[0].mergeBases.files.map((file) => file.status),
    ["verified", "unreadable", "unreadable", "unreadable"],
  );
});
