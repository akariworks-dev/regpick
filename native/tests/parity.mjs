// Compare public process behaviour against the checked-out npm CLI. Both
// commands see the same project and cache. No registry network is required.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parseRegpickResult } from "../../dist/result.mjs";

const bin = fileURLToPath(new URL("../../bin/regpick.js", import.meta.url));
const native =
  process.env.REGPICK_NATIVE_BIN ??
  fileURLToPath(
    new URL(
      "../../target/debug/regpick" + (process.platform === "win32" ? ".exe" : ""),
      import.meta.url,
    ),
  );
const hash = (value) => createHash("sha256").update(value).digest("hex");

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "regpick-parity-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (name, value) =>
    writeFileSync(
      join(cwd, name),
      typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value),
    );
  const run = (binary, ...args) => {
    const { status, signal, stdout, stderr, error } = spawnSync(binary, args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        REGPICK_CACHE_DIR: join(root, "cache"),
      },
    });
    assert.ifError(error);
    assert.equal(signal, null);
    return { status, stdout, stderr };
  };
  const compare = (...args) => {
    const expected = run(process.execPath, bin, ...args, "--json");
    const actual = run(native, ...args, "--json");
    const report = parseRegpickResult(actual.stdout);
    assert.equal(report.status, "parsed", actual.stdout);
    assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout), args.join(" "));
    assert.equal(actual.status, expected.status, actual.stderr);
    assert.equal(actual.stderr, "");
    return report;
  };
  return { write, compare, cwd, run };
}

test("status preserves v5 file states, path findings and pending markers", (t) => {
  const { write, compare } = project(t);
  compare("--version");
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
      "../../src/__tests__/helpers/interrupt.ts",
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
      assert.match(resumed.stderr, /Recovery completed/);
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

test("list resolves registry aliases, inline metadata and nested references", (t) => {
  const { cwd, write, compare, run } = project(t);
  mkdirSync(join(cwd, "lib"));
  write("regpick.config.json", { registry: { sources: { lib: "./lib" } } });
  write("lib/row.json", {
    name: "table-row",
    version: "0.2.0",
    type: "registry:component",
    files: [],
  });
  write(
    "lib/registry.json",
    "\ufeff" +
      JSON.stringify({
        items: [{ name: "row", href: "row.json" }, { title: "title", files: [] }, { files: [] }],
      }),
  );
  compare("list");
  compare("list", "lib");
  compare("list", "./lib/registry.json");
  assert.equal(run(native, "list", "lib").status, 0);
  write("lib/registry.json", [{ name: "row" }, { name: "row" }]);
  compare("list", "lib");
  compare("list", "nonexistent");
  compare("list", "a", "b");
  write("lib/registry.json", [{ name: "row", href: "registry.json" }]);
  compare("list", "lib");
});

test("HTTP validators, offline cache and clean work across runtimes", async (t) => {
  const { cwd, compare, run } = project(t);
  const hits = [];
  const server = createServer((req, res) => {
    hits.push([req.url, req.headers["if-none-match"]]);
    res.setHeader("cache-control", req.url === "/private" ? "no-store" : "max-age=0");
    res.setHeader("etag", '"v1"');
    if (req.headers["if-none-match"] === '"v1"') {
      res.writeHead(304).end();
      return;
    }
    res.end(JSON.stringify([{ name: "network", type: "registry:file", files: [] }]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const fetch = async (program, path) => {
    const { stdout } = await promisify(execFile)(
      program,
      [...(program === native ? [] : [bin]), "list", url + path, "--cache", "--json"],
      { cwd, env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") } },
    );
    assert.equal(JSON.parse(stdout).components[0].name, "network");
  };
  await fetch(native, "/rust");
  compare("list", url + "/rust", "--offline");
  await fetch(process.execPath, "/node");
  compare("list", url + "/node", "--offline");
  await fetch(native, "/node");
  await fetch(process.execPath, "/rust");
  assert.deepEqual(hits, [
    ["/rust", undefined],
    ["/node", undefined],
    ["/node", '"v1"'],
    ["/rust", '"v1"'],
  ]);
  compare("cache", "list");
  await fetch(native, "/private");
  compare("list", url + "/private", "--offline");
  assert.equal(run(native, "cache", "clean", "--yes", "--http-only").status, 0);
  compare("cache", "list");
  compare("list", url + "/rust", "--offline");
  assert.equal(hits.length, 5);
});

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

test("validate checks every file, dependency, target and package in registry order", (t) => {
  const { write, compare, run } = project(t);
  const file = (target, content = "export {}") => ({ content, target });
  const verify = (items) => {
    write("lib.json", items);
    compare("validate", "lib.json");
    return JSON.parse(run(native, "validate", "lib.json", "--json").stdout);
  };
  const a = {
    name: "a",
    files: [
      file("lib/a.ts", "export {b} from './b.js'; import './other.css'; require('./unknown');"),
    ],
  };
  const b = { name: "b", files: [file("lib/b.ts", "export const b = 1;")] };
  const c = { name: "c", registryDependencies: ["a", "b"], files: [] };
  const d = { name: "d", registryDependencies: ["a"], files: [] };
  write("unknown.ts", "// Host files must not satisfy a registry contract.");
  assert.deepEqual(verify([a, b, c, d]).issues[0].affected, ["a", "d"]);
  verify([a, b, c, d, { name: "other", files: [file("lib/b.tsx")] }]);
  assert.equal(
    verify([
      { ...a, registryDependencies: ["b"], files: [file("lib/a.ts", "export * from './b'")] },
      b,
      c,
      d,
    ]).status,
    "ok",
  );
  verify([
    {
      ...a,
      dependencies: ["--invalid", "ui@^1"],
      registryDependencies: ["b", "missing", "missing"],
    },
    { ...b, devDependencies: ["ui@^2"], registryDependencies: ["a"] },
    { files: [file("bad.ts", "import from ;")] },
  ]);
  verify([a, { name: "dup", files: [file("lib/a.ts")] }]);
  verify([{ name: "out", files: [file("../outside.ts")] }]);
  verify([{ name: "ops", cssVars: { light: {} }, envVars: { X: "sensitive" }, files: [] }]);
  verify([
    {
      name: "tokens",
      jsonProperties: [
        { path: "en.json", pointer: "/button", value: "a" },
        { path: "en.json", pointer: "/button/short", value: 1 },
      ],
    },
    { name: "alt", jsonProperties: [{ path: "en.json", pointer: "/button", value: "b" }] },
  ]);
  verify([{ name: "bad", files: [{ path: "missing.ts" }, { target: "exception.ts" }] }]);
});
