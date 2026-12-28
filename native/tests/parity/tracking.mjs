import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { native, project, hash } from "./project.mjs";

test("track verifies every original in Git and never mutates code, manifests or packages", (t) => {
  const { write, cwd, run, compare } = project(t);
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
    return cmd.stdout.trim();
  };
  const original = "export const first = 1;\n";
  const local = "export const first = 42;\n";
  write("lib.json", [
    { name: "a", files: [{ target: "a.ts", content: original }], dependencies: ["uninstalled@^2"] },
    { name: "b", files: [{ target: "b.ts", content: "export {};" }] },
  ]);
  write("a.ts", original);
  write("package.json", { name: "fixture" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "originals");
  write("b.ts", "export {};");
  compare("track", "lib.json", "a", "b", "--diff");
  compare("track", "lib.json", "b", "--from", "HEAD", "--diff");
  const failed = run(
    native,
    "track",
    "lib.json",
    "a",
    "b",
    "--from",
    "HEAD",
    "--portable",
    "--yes",
  );
  assert.equal(failed.status, 1);
  assert.equal(existsSync(join(cwd, "regpick.lock.json")), false);
  assert.equal(existsSync(join(cwd, ".regpick")), false);
  write("a.ts", local);
  compare("track", "lib.json", "a", "--diff");
  compare("track", "lib.json", "a", "--from", "HEAD", "--diff");
  const command = run(native, "track", "lib.json", "a", "--from", "HEAD", "--yes");
  assert.equal(command.status, 0, command.stderr);
  const lock = JSON.parse(readFileSync(join(cwd, "regpick.lock.json"), "utf8"));
  assert.equal(lock.components.a.trackedFrom, git("rev-parse", "HEAD"));
  assert.equal(lock.components.a.files[0].hash, hash(original));
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), local);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")), {
    name: "fixture",
  });
  compare("track", "lib.json", "a", "--bases");
  compare("track", "lib.json", "a", "b", "--diff", "--portable");
  compare("doctor", "--bases");
  compare("update", "--merge", "--check");
  write("lib.json", [{ name: "a", files: [{ target: "a.ts", content: "updated" }] }]);
  compare("track", "lib.json", "a", "--bases");
  compare("track", "lib.json", "a", "--from", "HEAD", "--diff");
  compare("track", "lib.json", "a", "--from", "--invalid", "--diff");
});

test("track --from reads the historical layout and registry without evaluating old scripts", (t) => {
  const { write, cwd, run, compare } = project(t);
  const git = (...args) => {
    const c = run(
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    );
    assert.equal(c.status, 0, c.stderr);
  };
  write("regpick.config.json", { resolve: { targets: { "registry:file": "old" } } });
  write("lib.json", [{ name: "a", files: [{ path: "original.ts" }] }]);
  mkdirSync(join(cwd, "old"));
  write("old/original.ts", "export const x=1;");
  write("original.ts", "export const x=1;");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "historical");
  write("regpick.config.json", { resolve: { targets: { "registry:file": "new" } } });
  write("old/original.ts", "// edited");
  write("original.ts", "updated");
  compare("track", "lib.json", "a", "--from", "HEAD", "--diff", "--portable");
  const cmd = run(native, "track", "lib.json", "a", "--from", "HEAD", "--portable", "--yes");
  assert.equal(cmd.status, 0, cmd.stderr);
  assert.equal(readFileSync(join(cwd, "old", "original.ts"), "utf8"), "// edited");
  assert.equal(existsSync(join(cwd, "new")), false);
  compare("doctor", "--bases");
});
