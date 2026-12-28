import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project, hash } from "./project.mjs";

test("native add, npm review, native apply and immutable portable originals", (t) => {
  const { write, cwd, run, compare } = project(t);
  const original = "first\nsecond\nthird\n";
  const incoming = "first\nsecond\nTHIRD\n";
  const registry = (content) => ({
    items: [
      {
        name: "dep",
        version: "1",
        files: [{ path: "one.ts", target: "file.ts", content }],
        dependencies: ["foo@^1.0"],
      },
      {
        name: "main",
        registryDependencies: ["dep"],
        files: [{ target: "b.ts", content: 'import "./file"' }],
      },
    ],
  });
  const apply = (...args) => {
    const cmd = run(native, ...args, "--yes", "--no-install");
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  write("lib.json", registry(original));
  compare("update", "--check");
  compare("add", "lib.json", "main", "--diff", "--portable");
  compare("preview", "add", "lib.json", "--all");
  assert.deepEqual(readdirSync(cwd), ["lib.json"]);
  apply("add", "lib.json", "main", "--portable");
  compare("doctor", "--bases");
  compare("update", "--dry-run");
  compare("status");
  assert.equal(readFileSync(join(cwd, ".regpick", "bases", hash(original)), "utf8"), original);
  write("file.ts", "FIRST\nsecond\nthird\n");
  write("lib.json", registry(incoming));
  compare("conflicts", "update", "--check");
  compare("conflicts", "update", "--check", "--merge");
  compare("update", "--diff", "--check", "--explain");
  compare("update", "main", "--diff", "--merge", "--no-install");
  const review = () =>
    JSON.parse(
      run(process.execPath, bin, "update", "--merge", "--no-install", "--diff", "--json").stdout,
    );
  const plan = review();
  assert.equal(plan.components[0].files.details[0].action, "merge");
  const lock = readFileSync(join(cwd, "regpick.lock.json"));
  write("file.ts", "FIRST v2\nsecond\nthird\n");
  const stale = run(
    native,
    "update",
    "--merge",
    "--no-install",
    "--yes",
    "--expect-plan",
    plan.planId,
  );
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /no longer matches/);
  assert.deepEqual(readFileSync(join(cwd, "regpick.lock.json")), lock);
  assert.equal(existsSync(join(cwd, ".regpick", "bases", hash(incoming))), false);
  apply("update", "--merge", "--expect-plan", review().planId);
  assert.equal(readFileSync(join(cwd, "file.ts"), "utf8"), "FIRST v2\nsecond\nTHIRD\n");
  assert.equal(readFileSync(join(cwd, ".regpick", "bases", hash(incoming)), "utf8"), incoming);
  compare("status");
  compare("update", "--check", "--merge");
  assert.equal(existsSync(join(cwd, ".regpick-journal.json")), false);
});

test("nested sources, aliases, host imports, packages and scoped updates share approval evidence", (t) => {
  const { write, cwd, run, compare } = project(t);
  mkdirSync(join(cwd, "reg"));
  write("regpick.config.json", {
    registry: { sources: { lib: "./reg" } },
    resolve: { aliases: { "@/": "./", "@/nested/": "./host/" } },
  });
  write("package.json", { name: "fixture", devDependencies: { react: "^19" } });
  write("reg/registry.json", [
    { name: "a", path: "nested.json" },
    {
      name: "b",
      files: [{ target: "b.ts", content: "export {a} from './a.js';" }],
      registryDependencies: ["a"],
    },
  ]);
  const nested = ["@org/pkg@^2", "react@^18 || ^19"];
  write("reg/nested.json", {
    name: "internal",
    files: [{ path: "one.ts", target: "a.ts" }],
    dependencies: nested,
  });
  write("reg/one.ts", "export const a = 1;\n");
  compare("add", "lib", "b", "--diff");
  const installed = run(native, "add", "lib", "b", "--save-base", "--yes", "--no-install");
  assert.equal(installed.status, 0, installed.stderr);
  compare("doctor", "--bases");
  write("reg/nested.json", {
    name: "internal",
    files: [{ path: "one.ts", target: "a.ts" }],
    dependencies: [...nested, "other@~2.1"],
    devDependencies: ["test@2"],
  });
  write("reg/one.ts", "export { a } from '@/nested/lib.js';\n");
  compare("update", "--registry", "lib", "a", "--check");
  mkdirSync(join(cwd, "host"));
  write("host/lib.ts", "export const a = 2;\n");
  write("yarn.lock", "# unchanged\n");
  compare("update", "--registry", "lib", "a", "--check", "--diff", "--explain");
  compare("update", "--exclude", "b", "--no-install", "--diff");
  compare("update", "--registry", "lib", "--exclude", "a", "--dry-run");
  compare("update", "b", "--offline", "--merge", "--diff");
  const plan = JSON.parse(run(native, "update", "a", "--dry-run", "--json", "--no-install").stdout);
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  const command = run(
    process.execPath,
    bin,
    "update",
    "a",
    "--expect-plan",
    plan.planId,
    "--no-install",
    "--yes",
  );
  assert.equal(command.status, 0, command.stderr);
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf-8"), "export { a } from './host/lib.js';\n");
});

test("add protects untracked files, skips orphan dependencies and refuses incomplete plans", (t) => {
  const { write, cwd, compare, run } = project(t);
  const dep = { name: "dep", files: [{ target: "dep.ts", content: "export {}" }] };
  const app = {
    name: "app",
    registryDependencies: ["dep"],
    files: [{ target: "app.ts", content: "export {}" }],
  };
  write("lib.json", [app, dep]);
  write("app.ts", "untracked");
  compare("add", "lib.json", "--all", "--diff");
  compare("conflicts", "add", "lib.json", "app", "--check");
  const stopped = run(native, "add", "lib.json", "app", "--yes");
  assert.equal(stopped.status, 1);
  assert.equal(existsSync(join(cwd, "dep.ts")), false);
  write("regpick.config.json", { install: { overwritePolicy: "skip" } });
  compare("add", "lib.json", "app", "--diff");
  const skip = run(native, "add", "lib.json", "app", "--yes");
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(existsSync(join(cwd, "dep.ts")), false);
  compare("add", "lib.json", "app", "--overwrite", "--diff");
  write("lib.json", [{ ...app, registryDependencies: ["x"] }]);
  compare("add", "lib.json", "app", "--dry-run");
  write("lib.json", [app, { ...dep, registryDependencies: ["app"] }]);
  compare("add", "lib.json", "--all", "--diff");
  write("lib.json", [{ ...dep, dependencies: ["-D"] }]);
  compare("add", "lib.json", "--all", "--dry-run");
  write("lib.json", [{ ...dep, dependencies: ["x@1", "x@2"] }]);
  compare("add", "lib.json", "--all", "--dry-run");
  compare("conflicts", "add", "lib.json", "dep");
});

test("candidate comparison is local, immutable and never an apply ID", (t) => {
  const { write, cwd, compare, run } = project(t);
  const original = "a";
  write("a.ts", original);
  const record = {
    name: "a",
    installedAt: "today",
    source: "https://registry.invalid/test",
    version: "1",
    registryDependencies: [],
    files: [{ path: "a.ts", hash: hash(original) }],
  };
  write("regpick.lock.json", { lockfileVersion: 5, components: { a: record } });
  const args = [
    "update",
    "--offline",
    "--registry",
    record.source,
    "--candidate",
    "candidate.json",
  ];
  write("candidate.json", [{ name: "a", version: "2", files: [{ target: "a.ts", content: "b" }] }]);
  compare(...args, "--diff", "--explain");
  const preview = JSON.parse(run(native, ...args, "--json", "--check").stdout);
  assert.equal(preview.planId, undefined);
  assert.equal(preview.status, "updates_available");
  assert.equal(run(native, ...args, "--yes").status, 1);
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), original);
  write("candidate.json", [
    { name: "a", files: [{ url: "https://registry.invalid/file", content: "inline" }] },
  ]);
  compare(...args, "--diff");
  write("candidate.json", '[{"name":"a","name":"b","files":[]}]');
  compare(...args, "--check");
});
