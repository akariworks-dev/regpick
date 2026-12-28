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
