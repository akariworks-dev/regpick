import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  bin,
  native,
  project,
  hash,
  version,
  referenceVersion,
  readSharedResult,
} from "./project.mjs";

test("each engine reports its own package version in the v1 envelope", (t) => {
  const { run, write } = project(t);
  write("regpick.config.mjs", "throw new Error('must not evaluate')");
  for (const [command, expected] of [
    [[process.execPath, bin], referenceVersion],
    [[native], version],
  ]) {
    for (const flag of ["-v", "--version"]) {
      const actual = run(...command, flag, "--json");
      assert.equal(actual.status, 0, actual.stderr);
      assert.equal(actual.stderr, "");
      readSharedResult(actual.stdout);
      assert.deepEqual(JSON.parse(actual.stdout), {
        schemaVersion: 1,
        status: "version",
        version: expected,
      });
    }
  }
});

test("status preserves v5 file states, path findings and pending markers", (t) => {
  const { write, compare } = project(t);
  compare("status");
  const bytes = Buffer.from([255, 0, 13, 10]);
  write("regpick.config.mjs", "throw new Error('must not evaluate configuration')");
  write("ui", bytes);
  write("edited", "local");
  write("legacy", "");
  write(".regpick-journal.json", "interrupted");
  write("regpick.lock.json", {
    lockfileVersion: 5,
    extra: { arbitrary: "metadata" },
    components: {
      "button#2": {
        name: "button",
        installedAt: "before",
        source: "registry.json",
        version: "2",
        files: [
          { path: "ui", hash: hash(bytes) },
          { path: "edited", hash: hash("original") },
          { path: "gone", hash: hash("") },
          { path: "legacy" },
        ],
        skippedPaths: ["skipped"],
      },
      card: {
        name: "card",
        installedAt: "before",
        files: [{ path: "ui/card.ts", hash: hash("card") }],
      },
    },
  });
  compare("status");
});

test("status rejects ambiguous or invalid state before reading files", (t) => {
  const { write, compare } = project(t);
  const record = { name: "item", installedAt: "", source: "./dir", files: [] };
  for (const contents of [
    { lockfileVersion: 4, components: {} },
    '{"lockfileVersion":5,"components":{},"meta":[{"a":1,"\\u0061":2}]}',
    {
      lockfileVersion: 5,
      components: { first: record, other: { ...record, source: "dir/registry.json" } },
    },
    {
      lockfileVersion: 5,
      components: { key: { ...record, files: [{ path: "file", hash: null }] } },
    },
    { lockfileVersion: 5, components: { key: { ...record, files: [{ path: ".git/HEAD" }] } } },
  ]) {
    write("regpick.lock.json", contents);
    compare("status");
  }
});

test(
  "parent links cannot hide outside or protected targets",
  { skip: process.platform === "win32" },
  (t) => {
    const { write, compare, cwd } = project(t);
    mkdirSync(join(cwd, ".git"));
    symlinkSync("..", join(cwd, "out"));
    symlinkSync(".git", join(cwd, "alias"));
    for (const path of ["out/missing/a.ts", "alias/config", "regpick.lock.json"]) {
      write("regpick.lock.json", {
        lockfileVersion: 5,
        components: {
          key: {
            name: "item",
            installedAt: "",
            source: "./dir",
            files: [{ path }],
          },
        },
      });
      compare("status");
    }
  },
);

test(
  "native recovery replays interrupted npm writes with byte-exact backups",
  { skip: process.platform === "win32" },
  async (t) => {
    const { tsImport } = await import("tsx/esm/api");
    const { interruptAfter } = await tsImport(
      "../../../verification/legacy/interrupt.ts",
      import.meta.url,
    );
    for (const step of [
      "write_journal",
      "replace.ts",
      "create.ts",
      "commit_files",
      "regpick.lock.json",
      "commit_lockfile",
    ]) {
      const { write, cwd, run } = project(t);
      const original = '{\r\n\t"components": {}, "lockfileVersion":5, "extra":"keep"\r\n}\r\n';
      write("regpick.lock.json", original);
      write("replace.ts", "human");
      write("registry.json", {
        name: "pair",
        files: ["replace.ts", "create.ts"].map((target) => ({ target, content: "registry" })),
      });
      write("crash.mjs", interruptAfter(step));
      const interrupted = run(
        process.execPath,
        "--import",
        "./crash.mjs",
        bin,
        "add",
        "registry.json",
        "pair",
        "--overwrite",
        "--yes",
      );
      assert.equal(interrupted.status, 86, interrupted.stderr);
      const resumed = run(native, "init", "--yes");
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.match(resumed.stdout, /Recovery completed/);
      assert.equal(resumed.stderr, "");
      const committed = step === "commit_lockfile";
      assert.equal(readFileSync(join(cwd, "replace.ts"), "utf8"), committed ? "registry" : "human");
      assert.equal(existsSync(join(cwd, "create.ts")), committed);
      if (!committed) assert.equal(readFileSync(join(cwd, "regpick.lock.json"), "utf8"), original);
      assert.deepEqual(
        readdirSync(cwd).filter((name) => name.startsWith(".regpick")),
        [],
      );
      const twice = run(native, "init", "--yes");
      assert.equal(twice.status, 0, twice.stderr);
      assert.equal(twice.stderr, "");
    }
  },
);

test("remove protects edits, dependency closure and untracked paths", (t) => {
  const { cwd, write, compare, run } = project(t);
  const original = hash("original");
  const record = {
    name: "item",
    source: "registry.json",
    version: "1",
    installedAt: "",
    registryDependencies: [],
    files: ["clean", "modified", "missing", "legacy"].map((path) => ({
      path,
      ...(path !== "legacy" && { hash: original }),
    })),
    skippedPaths: ["skipped"],
  };
  const child = {
    ...record,
    name: "child",
    files: [],
    registryDependencies: ["item"],
    extension: "keep",
  };
  write("regpick.lock.json", {
    lockfileVersion: 5,
    custom: true,
    components: { a: record, b: child },
  });
  write("clean", "original");
  write("modified", "user");
  write("legacy", "original");
  write("skipped", "local");
  write("regpick.config.mjs", "throw new Error('removal must not load this file')");
  compare("preview", "remove", "item");
  compare("remove", "item", "child", "--dry-run");
  compare("remove", "unknown", "--dry-run");
  const preview = run(native, "remove", "item", "child", "--json");
  assert.equal(preview.status, 1);
  assert.equal(readFileSync(join(cwd, "clean"), "utf8"), "original");
  const result = run(native, "remove", "child", "item", "--yes");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(cwd, "clean")), false);
  for (const [name, bytes] of [
    ["modified", "user"],
    ["legacy", "original"],
    ["skipped", "local"],
  ]) {
    assert.equal(readFileSync(join(cwd, name), "utf8"), bytes);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "regpick.lock.json"))), {
    lockfileVersion: 5,
    custom: true,
    components: {},
  });
  compare("status");
});

test("remove resolves duplicate names by source and leaves retained owners intact", (t) => {
  const { cwd, write, compare, run } = project(t);
  const a = {
    name: "card",
    source: "lib/registry.json",
    installedAt: "",
    files: [],
    registryDependencies: [],
  };
  const b = { ...a, source: "alt.json", tag: "preserve" };
  write("regpick.config.json", { registry: { sources: { lib: "./lib" } } });
  write("regpick.lock.json", { lockfileVersion: 5, components: { first: a, second: b } });
  compare("preview", "remove", "card");
  compare("preview", "remove", "card", "--registry", "lib");
  const result = run(native, "remove", "card", "--registry", "lib", "--yes");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "regpick.lock.json"))).components, {
    second: b,
  });
});

test("external files require explicit project settings and are never removed", (t) => {
  const { cwd, run, write, compare } = project(t);
  const allow = { install: { allowOutsideProject: true } };
  const external = join(cwd, "../other");
  mkdirSync(external);
  symlinkSync(external, join(cwd, "linked"), "junction");
  const add = ["add", "catalog.json", "card"];
  const registry = (content) =>
    write("catalog.json", {
      name: "card",
      files: [
        { path: "one.ts", target: "../other/new/one.ts", content },
        { path: "two.ts", target: "linked/two.ts", content },
      ],
    });
  registry("original");
  compare(...add, "--dry-run");
  assert.notEqual(run(native, ...add, "--yes").status, 0);
  assert.deepEqual(readdirSync(external), []);
  write("regpick.config.json", allow);
  compare(...add, "--diff");
  const added = run(native, ...add, "--yes");
  assert.equal(added.status, 0, added.stderr);
  assert.equal(readFileSync(join(external, "new/one.ts"), "utf8"), "original");
  registry("updated");
  compare("update", "--diff");
  const updated = run(native, "update", "--yes");
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(readFileSync(join(external, "two.ts"), "utf8"), "updated");
  write("regpick.config.json", { ...allow, plugins: ["./missing.mjs"] });
  compare("status");
  compare("doctor");
  assert.equal(run(native, "status").status, 0);
  write("regpick.config.json", {});
  compare("status");
  compare("doctor");
  compare("remove", "card", "--dry-run");
  const preview = run(native, "remove", "card", "--dry-run", "--json");
  assert.equal(preview.stdout.match(/keep_external/g)?.length, 2);
  assert.equal(run(native, "remove", "card", "--yes").status, 0);
  assert.equal(readFileSync(join(external, "new/one.ts"), "utf8"), "updated");
  assert.equal(readFileSync(join(external, "two.ts"), "utf8"), "updated");
});

test("external permission never allows Git metadata or project state through a link", (t) => {
  const { cwd, write, compare, run } = project(t);
  write("regpick.config.json", { install: { allowOutsideProject: true } });
  mkdirSync(join(cwd, "../.git"));
  symlinkSync(join(cwd, "../.git"), join(cwd, "git-link"), "junction");
  for (const target of ["../.git/config", "git-link/HEAD", "regpick.lock.json"]) {
    write("catalog.json", { name: "button", files: [{ path: "file", target, content: "wrong" }] });
    compare("add", "catalog.json", "button", "--dry-run");
    assert.notEqual(run(native, "add", "catalog.json", "button", "--yes").status, 0);
    assert.ok(!existsSync(join(cwd, target)));
  }
});
