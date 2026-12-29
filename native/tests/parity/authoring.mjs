import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project, referenceVersion, version } from "./project.mjs";

test("pack generates the same bytes from Oxc imports and guards the destination", (t) => {
  const { write, cwd, run, compare } = project(t);
  mkdirSync(join(cwd, "ui"));
  write(
    "ui/panel.tsx",
    '\ufeffimport "node:fs/promises"; import "path"; import "react"; import "@org/pkg/x"; import "./card.js"; import "./own.png"; export const el=<p>{import("nested/tool")}</p>;',
  );
  write(
    "ui/card.ts",
    'import data = require("package-one"); const x = <number>data.result; type Value=import("types/lib").Value; export type { Helper } from "@org/util/types";',
  );
  const npm = run(process.execPath, bin, "pack", "ui", "dist/lib.json");
  assert.equal(npm.status, 0, npm.stderr);
  const file = join(cwd, "dist/lib.json");
  const expected = readFileSync(file, "utf8");
  assert.equal(run(native, "pack", "ui", "dist/lib.json").status, 1);
  const result = run(native, "pack", "ui", "dist/lib.json", "--force");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(file, "utf8"), expected);
  compare("validate", "dist/lib.json");
  const defaultOutput = run(native, "pack", "ui");
  assert.equal(defaultOutput.status, 0, defaultOutput.stderr);
  compare("list", "ui");
  for (const name of [
    "package.json",
    "regpick.lock.json",
    "tsconfig.app.json",
    ".git/data.json",
    ".regpick/bases/test.json",
    "bad.txt",
  ]) {
    const cmd = run(native, "pack", "ui", name, "--force");
    assert.notEqual(cmd.status, 0, name);
    assert.equal(existsSync(join(cwd, name)), false);
  }
  write("ui/card.ts", 'import "./panel";');
  for (const wrong of ['import "./card";', 'import "./missing";']) {
    write("ui/panel.tsx", wrong);
    const cmd = run(native, "pack", "ui", "dist/lib.json", "--force");
    assert.notEqual(cmd.status, 0);
    assert.equal(readFileSync(file, "utf8"), expected);
  }
});

test("registry and extension scaffolds pin the running version, preserve other bytes and preview without hooks", (t) => {
  const rust = project(t),
    node = project(t);
  for (const kind of ["registry", "source", "transform", "resource"]) {
    const name = "team-" + kind;
    const args =
      kind === "registry"
        ? ["create", "registry", name]
        : ["create", "plugin", name, "--type", kind];
    const dry = rust.run(native, ...args, "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Preview only/);
    assert.equal(existsSync(join(rust.cwd, name)), false);
    assert.equal(rust.run(native, ...args).status, 1);
    const result = rust.run(native, ...args, "--yes");
    assert.equal(result.status, 0, result.stderr);
    const ref = node.run(process.execPath, bin, ...args, "--yes");
    assert.equal(ref.status, 0, ref.stderr);
    const dir = join(rust.cwd, name),
      expected = join(node.cwd, name);
    assert.deepEqual(readdirSync(dir).sort(), readdirSync(expected).sort());
    for (const key of readdirSync(dir)) {
      let contents = readFileSync(join(expected, key), "utf8");
      if (key === "package.json") {
        assert.equal(JSON.parse(contents).devDependencies.regpick, referenceVersion);
        contents = contents.replace(`"regpick": "${referenceVersion}"`, `"regpick": "${version}"`);
        assert.equal(JSON.parse(contents).devDependencies.regpick, version);
      }
      assert.equal(readFileSync(join(dir, key), "utf8"), contents, key);
    }
    const check = rust.run(native, "--cwd", dir, "validate", "demo", "--offline", "--json");
    assert.equal(check.status, 0, check.stderr + check.stdout);
    const preview = rust.run(
      native,
      "--cwd",
      dir,
      "preview",
      "add",
      "demo",
      "label",
      "--diff",
      "--offline",
      "--json",
    );
    assert.equal(preview.status, 0, preview.stderr + preview.stdout);
    assert.equal(existsSync(join(dir, "src")), false);
    assert.match(rust.run(native, ...args, "--yes").stderr, /Destination already exists/);
  }
  for (const name of ["CON", "com5", "regpick", "../project", "--help", "file", "a".repeat(65)]) {
    const result = rust.run(native, "create", "registry", "--yes", "--", name);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /non-reserved/);
  }
});

test("help for commands and shell completion are independent of project configuration", (t) => {
  const { write, run, compare } = project(t);
  write("regpick.config.mjs", "throw new Error('must not evaluate')");
  for (const args of [
    [],
    ["--help"],
    ["help", "start"],
    ["help", "nonexistent"],
    ["add", "--help"],
    ["preview", "update", "-h"],
    ["preview"],
    ["preview", "other", "--help"],
    ["statuz"],
    ["udpate"],
    ["hep"],
  ])
    compare(...args);
  for (const shell of ["bash", "zsh"]) {
    const actual = run(native, "completion", shell);
    assert.deepEqual(actual, run(process.execPath, bin, "completion", shell));
    assert.match(actual.stdout, /^# Regpick completion/);
  }
  assert.equal(run(native, "completion", "fish").status, 1);
});

test("demo uses the reviewed plan, shows both line ranges and cannot touch or load the caller even under TMPDIR", (t) => {
  const { write, cwd, compare } = project(t);
  write("regpick.config.mjs", "throw new Error('caller config loaded')");
  write(".regpick-journal.json", "pending");
  write("package.json", "not a manifest");
  write("components.json", "not a registry");
  const snapshot = () =>
    readdirSync(cwd)
      .sort()
      .map((p) => [p, readFileSync(join(cwd, p))]);
  const before = snapshot();
  const { status, stdout, stderr } = spawnSync(native, ["demo"], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      REGPICK_CACHE_DIR: "invalid-relative-path",
    },
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /working_tree +src\/components\/ui\/button.tsx/);
  const plans = [...stdout.matchAll(/Plan ID ([a-f0-9]{64})/g)];
  assert.equal(plans.length, 1);
  assert.ok(stdout.includes("--expect-plan " + plans[0][1] + " --yes"));
  assert.match(stdout, /Local +changed line 4\n +Registry +changed line 6\n +Proposed merge/);
  assert.match(stdout, /Merged src\/components\/ui\/button.tsx/);
  assert.match(stdout, /modified +src\/components\/ui\/button.tsx[\s\S]+No updates found/);
  assert.match(
    stdout,
    /Local +changed line 4\n +Registry +changed line 4, changed line 6\n +Comparison only/,
  );
  assert.match(stdout, /Overlap +local line 4 \| registry line 4/);
  assert.match(stdout, /Also review +registry line 6/);
  assert.match(stdout, /Keeping your file now would skip the height change on line 6/);
  assert.match(stdout, /Update blocked by 1 file conflict/);
  assert.match(stdout, /keep_modified[\s\S]+Demo cleaned up/);
  compare("demo");
  assert.deepEqual(snapshot(), before);
});

test(
  "plain local operations work without Node or Git and unavailable adapters cannot approve a plan",
  { skip: process.platform === "win32" },
  (t) => {
    const { write, cwd } = project(t);
    const local = (expected, ...args) => {
      const { status, stdout, stderr, error } = spawnSync(native, args, {
        cwd,
        env: {
          ...process.env,
          PATH: join(cwd, "no-executables"),
          REGPICK_CACHE_DIR: join(cwd, "..", "cache"),
        },
        encoding: "utf8",
      });
      assert.ifError(error);
      assert.equal(status, expected, args.join(" ") + "\n" + stderr + stdout);
      return stdout;
    };
    const publish = (content) =>
      write("lib.json", { items: [{ name: "a", files: [{ target: "a.ts", content }] }] });
    local(0, "init", "--yes");
    publish("one\ntwo\nthree\n");
    local(0, "add", "lib.json", "a", "--yes", "--no-install", "--portable");
    local(0, "status", "--json");
    write("tsconfig.json", {});
    write("a.ts", "ONE\ntwo\nthree\n");
    publish("one\ntwo\nTHREE\n");
    const args = ["update", "--merge", "--no-install"];
    const checked = JSON.parse(local(1, ...args, "--diff", "--typecheck", "--json"));
    assert.equal(checked.typecheck.status, "incomplete");
    assert.ok(!("planId" in checked));
    const preview = JSON.parse(local(0, ...args, "--diff", "--json"));
    assert.equal(preview.components[0].files.details[0].action, "merge");
    assert.match(preview.planId, /^[0-9a-f]{64}$/);
    local(0, ...args, "--yes", "--expect-plan", preview.planId);
    assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), "ONE\ntwo\nTHREE\n");
    write("regpick.config.mjs", "export default (() => ({}))()");
    const blocked = JSON.parse(local(1, "update", "--check", "--json"));
    assert.equal(blocked.error.code, "ConfigError");
    assert.match(local(0, "demo"), /Offline demo/);
  },
);
