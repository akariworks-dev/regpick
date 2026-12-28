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
  linkSync,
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

test("JSON members are managed once per document, across owners and npm approval IDs", (t) => {
  const { write, cwd, run, compare } = project(t);
  const original =
    '\ufeff{\r\n  "secret": "unrelated secret",\r\n  "theme": {\r\n    "local": 1.00\r\n  }\r\n}\r\n';
  const file = join(cwd, "theme.json");
  const registry = (value) => ({
    items: ["card", "button"].map((name) => ({
      name,
      files: [{ target: name + ".ts", content: "export const id=1;" }],
      jsonProperties: [
        { path: "theme.json", pointer: "/theme/radius", value },
        { path: "theme.json", pointer: "/theme/active", value: true },
        { path: "theme.json", pointer: "/fallback", value: null },
        { path: "theme.json", pointer: "/theme/accent", value: "blue" },
      ],
    })),
  });
  const apply = (...args) => {
    const cmd = run(native, ...args, "--yes");
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  write("theme.json", original);
  write("lib.json", registry(8));
  compare("add", "lib.json", "card", "--diff");
  write("regpick.config.json", { install: { jsonTargets: ["theme.json"] } });
  compare("add", "lib.json", "card", "--diff");
  const preview = run(native, "add", "lib.json", "card", "--diff", "--json");
  assert.doesNotMatch(preview.stdout, /unrelated secret/);
  assert.equal(JSON.parse(preview.stdout).jsonProperties.length, 4);
  apply("add", "lib.json", "card");
  assert.match(readFileSync(file, "utf8"), /"local": 1.00,\r\n    "radius": 8/);
  compare("add", "lib.json", "button", "--diff");
  apply("add", "lib.json", "button");
  compare("status");
  compare("doctor");
  write("lib.json", registry(12));
  compare("conflicts", "update", "button", "--check");
  compare("update", "card", "--diff");
  compare("update", "--diff");
  const reviewed = JSON.parse(run(process.execPath, bin, "update", "--diff", "--json").stdout);
  assert.equal(reviewed.jsonProperties.length, 4);
  assert.equal(reviewed.jsonProperties[0].action, "replace");
  const previous = readFileSync(file, "utf8");
  write("theme.json", previous + " ");
  assert.notEqual(run(native, "update", "--yes", "--expect-plan", reviewed.planId).status, 0);
  assert.equal(readFileSync(file, "utf8"), previous + " ");
  write("theme.json", previous);
  apply("update", "--expect-plan", reviewed.planId);
  compare("remove", "card", "--dry-run");
  apply("remove", "card");
  compare("remove", "button", "--dry-run");
  apply("remove", "button");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("JSON members protect local edits, objects, duplicate keys and missing parents", (t) => {
  const { write, cwd, run, compare } = project(t);
  const item = (value) => [
    {
      name: "item",
      files: [{ target: "id.txt", content: "local" }],
      jsonProperties: [{ path: "app.json", pointer: "/settings/count", value }],
    },
  ];
  write("lib.json", item(1));
  write("regpick.config.json", { install: { jsonTargets: ["app.json"] } });
  for (const text of [
    "{}",
    '{"settings":{"count":{}}}',
    '{"settings":{"count":2}}',
    '{"settings":{},"\\u0073ettings":{}}',
    "[]",
  ]) {
    write("app.json", text);
    compare("add", "lib.json", "item", "--diff", "--overwrite");
    compare("conflicts", "add", "lib.json", "item");
    const cmd = run(native, "add", "lib.json", "item", "--yes", "--overwrite");
    assert.notEqual(cmd.status, 0);
    assert.equal(readFileSync(join(cwd, "app.json"), "utf8"), text);
    assert.equal(existsSync(join(cwd, "id.txt")), false);
  }
  write("app.json", '{"settings":{}}');
  assert.equal(run(native, "add", "lib.json", "item", "--yes").status, 0);
  write("app.json", '{"settings":{"count":1.0}}');
  compare("status");
  compare("doctor");
  write("lib.json", item(2));
  compare("conflicts", "update");
  compare("update", "--diff", "--overwrite");
  compare("remove", "item", "--dry-run");
  assert.equal(run(native, "remove", "item", "--yes").status, 0);
  assert.equal(readFileSync(join(cwd, "app.json"), "utf8"), '{"settings":{"count":1.0}}');
});

test("CSS members isolate direct declarations, unmanaged edits and local keyframes", (t) => {
  const { write, cwd, run, compare } = project(t);
  const style =
    "\ufeff@layer base {\r\n  :root {\r\n    --token: 1px;\r\n    /* own */\r\n    --other: 2rem;\r\n  }\r\n}\r\n@theme static inline { --b: blue; @keyframes k { from { --b: red; } } }\r\n";
  const record = {
    name: "a",
    source: "./lib",
    installedAt: "today",
    files: [],
    registryDependencies: [],
    cssVariables: [
      { path: "ui.css", selector: ":root", name: "--token", value: "1px", managed: true },
      { path: "ui.css", selector: "@theme", name: "--b", value: "blue", managed: true },
    ],
  };
  write("regpick.lock.json", { lockfileVersion: 5, components: { a: record } });
  for (const text of [
    style,
    style.replace("1px", "2rem !important"),
    style.replace("--token:", "--token :"),
    style + ":root{}",
    style.replace(":root", ":root, .item"),
    style.replace(":root", "x"),
    style.replace("--other", "--token"),
  ]) {
    write("ui.css", text);
    compare("status");
    compare("remove", "a", "--dry-run");
  }
  write("ui.css", style);
  const cmd = run(native, "remove", "a", "--yes");
  assert.equal(cmd.status, 0, cmd.stderr);
  assert.equal(
    readFileSync(join(cwd, "ui.css"), "utf8"),
    style.replace("\r\n    --token: 1px;", "").replace(" --b: blue;", ""),
  );
});

test("member agreement handles JS numeric spellings and preserves owner notes after reordering", (t) => {
  const { write, cwd, run, compare } = project(t);
  const cfg = { install: { jsonTargets: ["numbers.json"] } };
  write("regpick.config.json", cfg);
  write("numbers.json", "{}");
  const registry = (values) => [
    {
      name: "numbers",
      files: [],
      jsonProperties: Object.entries(values).map(([name, value]) => ({
        path: "numbers.json",
        pointer: "/" + name,
        value,
      })),
    },
  ];
  write("lib.json", registry({ a: 1e-6, b: 1e-7, c: 1e20, d: 1e21 }));
  compare("add", "lib.json", "numbers", "--diff");
  const result = run(native, "add", "lib.json", "numbers", "--yes");
  assert.equal(result.status, 0, result.stderr);
  const file = join(cwd, "regpick.lock.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.components.numbers.jsonProperties[0].annotation = "preserve";
  write("regpick.lock.json", state);
  write("lib.json", registry({ d: 1e21, c: 1e20, b: 1e-7, a: 0.000002 }));
  compare("update", "--diff");
  assert.equal(run(native, "update", "--yes").status, 0);
  const snapshot = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(snapshot.components.numbers.jsonProperties[3].annotation, "preserve");
  compare("status");
  for (const paths of [["package.json"], ["../file.json"], ["file.css"], null]) {
    write("regpick.config.json", { install: { jsonTargets: paths } });
    const error = run(native, "list", "lib.json", "--json");
    assert.equal(error.status, 1);
    assert.equal(JSON.parse(error.stdout).error.code, "ConfigError");
  }
});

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

function shadcn(t) {
  const projectTools = project(t);
  const { cwd, write } = projectTools;
  mkdirSync(join(cwd, "r"));
  mkdirSync(join(cwd, "new-york-v4"));
  const config = {
    rsc: false,
    tsx: true,
    tailwind: { config: "", css: "./ui.css", cssVariables: true },
    aliases: { components: "~/blocks", utils: "~/shared/cn", lib: "~/lib", hooks: "~/hooks" },
    registries: { "@team": { url: "./r/{name}.json" }, "@shadcn": "{style}/{name}.json" },
  };
  write("components.json", config);
  write("tsconfig.json", '// comments\n{"compilerOptions":{"paths":{"~/*":["./src/*"],},},}');
  const sheet =
    "\ufeff@layer base {\r\n  :root {\r\n    /* private */\r\n    --other: 2rem\r\n  }\r\n  .dark {}\r\n}\r\n@theme static inline { @keyframes k { from { --b: red; } } }\r\n";
  write("ui.css", sheet);
  const ui = (name, content) => ({
    name,
    type: "registry:ui",
    files: [{ type: "registry:ui", path: "ui/" + name + ".tsx", content }],
  });
  const button = ui("button", 'import { cn } from "cn"\nexport const Button=cn("b")\n');
  write("new-york-v4/button.json", button);
  const card = (size) => ({
    ...ui(
      "card",
      '"use client";\n\nimport {Button} from "@/registry/new-york/button"\nimport {cn} from "@/lib/utils"\nexport const card=cn("card")\n',
    ),
    registryDependencies: ["button"],
    cssVars: { dark: { fg: "#fff" }, theme: { b: "blue" }, light: { radius: size } },
  });
  write("r/card.json", card("8px"));
  write("r/registry.json", {
    items: [
      { name: "card", type: "registry:ui", files: [{ path: "missing.tsx", type: "registry:ui" }] },
    ],
  });
  return { ...projectTools, ui, config, sheet, card, button };
}

test("shadcn namespaces, compiler paths, candidate edges, RSC and CSS preserve ownership", (t) => {
  const { write, cwd, run, compare, card, sheet } = shadcn(t);
  const apply = (...args) => {
    const cmd = run(native, ...args, "--yes", ...(args[0] === "remove" ? [] : ["--offline"]));
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  compare("list", "@team");
  compare("list", "@team/card");
  compare("validate", "@team", "--offline");
  compare("add", "@team", "--all", "--diff", "--offline");
  compare("add", "@team", "card", "--diff");
  compare("add", "@team/card", "--diff");
  apply("add", "@team/card", "--save-base");
  const content = readFileSync(join(cwd, "src/blocks/ui/card.tsx"), "utf8");
  assert.match(content, /~\/blocks\/ui\/button/);
  assert.doesNotMatch(content, /use client/);
  assert.match(readFileSync(join(cwd, "src/blocks/ui/button.tsx"), "utf8"), /~\/shared\/cn/);
  compare("status");
  compare("doctor", "--bases");
  compare("update", "--diff");
  write("r/card.json", card("12px"));
  compare("update", "--registry", "@team", "--explain", "--diff");
  compare("update", "--registry", "@team", "--exclude", "@shadcn/button", "--diff");
  write("candidate.json", { items: [card("14px")], regpickRegistry: "@team" });
  compare("update", "--registry", "@team", "--candidate", "candidate.json", "--check", "--diff");
  compare(
    "update",
    "--registry",
    "@team",
    "--candidate",
    "candidate.json",
    "--exclude",
    "@shadcn/button",
    "--diff",
  );
  const candidate = JSON.parse(
    run(
      native,
      "update",
      "--registry",
      "@team",
      "--candidate",
      "candidate.json",
      "--json",
      "--diff",
    ).stdout,
  );
  assert.equal(candidate.externalDependencies[0].status, "resolved");
  rmSync(join(cwd, "new-york-v4/button.json"));
  const retained = JSON.parse(
    run(
      native,
      "update",
      "--registry",
      "@team",
      "--candidate",
      "candidate.json",
      "--exclude",
      "@shadcn/button",
      "--json",
      "--diff",
    ).stdout,
  );
  assert.equal(retained.externalDependencies[0].status, "retained");
  apply("update", "--registry", "@team", "--exclude", "@shadcn/button");
  assert.match(readFileSync(join(cwd, "ui.css"), "utf8"), /--radius: 12px;/);
  compare("remove", "card", "--registry", "@team", "--dry-run");
  apply("remove", "card", "--registry", "@team");
  assert.equal(readFileSync(join(cwd, "ui.css"), "utf8"), sheet);
});

test("shadcn fails closed on unsafe endpoints, imports, declarations and inheritance", (t) => {
  const { write, cwd, run, compare, config, card, ui } = shadcn(t);
  for (const template of [
    "../r/{name}.json",
    "https://user:pw@example.invalid/{name}.json",
    "https://{name}.example.invalid/a.json",
    { url: "r/{name}.json", headers: {} },
  ]) {
    write("components.json", { ...config, registries: { "@team": template } });
    compare("add", "@team/card", "--diff", "--offline");
    assert.notEqual(run(native, "add", "@team/card", "--offline", "--yes").status, 0);
  }
  write("components.json", config);
  for (const raw of [
    card("url(x)"),
    ui("bad", ""),
    { ...card("8px"), registryDependencies: ["https://example.invalid/x"] },
    ui("card", 'import "@/components/ui/missing"'),
  ]) {
    write("r/card.json", raw);
    compare("add", "@team/card", "--diff", "--offline");
    assert.notEqual(run(native, "add", "@team/card", "--offline", "--yes").status, 0);
  }
  write("r/card.json", card("8px"));
  for (const cfg of [
    { extends: "./tsconfig" },
    { extends: "../tsconfig" },
    { compilerOptions: { paths: { "~/*": ["../shared/*"] } } },
  ]) {
    write("tsconfig.json", cfg);
    compare("add", "@team/card", "--diff", "--offline");
  }
  assert.equal(existsSync(join(cwd, "regpick.lock.json")), false);
});

test("shadcn tracks a kept client directive only with Git evidence", (t) => {
  const { write, cwd, run, compare, ui } = shadcn(t);
  const original = '"use client";\n\nexport const item = 1;\n';
  const file = "src/blocks/ui/row.tsx";
  write("r/row.json", ui("row", original));
  mkdirSync(join(cwd, "src/blocks/ui"), { recursive: true });
  write(file, original);
  compare("track", "@team/row", "--diff", "--offline");
  let report = JSON.parse(run(native, "track", "@team/row", "--diff", "--json").stdout);
  assert.equal(report.components[0].files[0].needsInstallationCommit, true);
  const git = (...args) => {
    const cmd = run(
      "git",
      "-c",
      "user.name=parity",
      "-c",
      "user.email=parity@example.test",
      ...args,
    );
    assert.equal(cmd.status, 0, cmd.stderr);
  };
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "installation");
  write(file, original + "// local\n");
  compare("track", "@team/row", "--from", "HEAD", "--diff", "--offline");
  const result = run(native, "track", "@team/row", "--from", "HEAD", "--yes", "--offline");
  assert.equal(result.status, 0, result.stderr);
  compare("status");
  compare("track", "@team/row", "--diff");
  write("r/row.json", ui("row", original.replace("1", "2")));
  compare("update", "--merge", "--diff");
  const state = JSON.parse(readFileSync(join(cwd, "regpick.lock.json"), "utf8"));
  assert.deepEqual(state.components["@team/row"].files[0].shadcnTransform, { useClient: "keep" });
});

test("shadcn schema validation is offline, data-only and redacts private keys", (t) => {
  const { compare, write, run } = project(t);
  write("regpick.config.mjs", "throw new Error('schema validation must not load this')");
  const item = {
    name: "button",
    type: "registry:ui",
    files: [{ type: "registry:ui", path: "ui/button.tsx" }],
  };
  const check = (...args) => compare("validate", "build.json", "--format", "shadcn", ...args);
  check();
  for (const document of [
    item,
    { name: "acme", items: [item] },
    { ...item, type: "registry:none" },
    { ...item, files: [{ type: "registry:page", path: "x.ts" }] },
    { items: [{ ...item, type: "registry:font" }] },
    { ...item, envVars: { SECRET_KEY: 5 }, css: { "#private": { key: [] } } },
    { items: [{ ...item, cssVars: { light: { private: 25 } } }] },
    { ...item, style: "default", font: {} },
    { items: [{}] },
    7,
    {},
    '{"name":"a","name":"b"}',
    Buffer.from([255]),
    { items: [], include: ["url"] },
  ]) {
    write("build.json", document);
    check();
  }
  check("--registry", "@scope");
  compare("validate", "https://example.invalid/build.json", "--format", "shadcn");
  write("build.json", { ...item, envVars: { SECRET_KEY: 2 } });
  const result = run(native, "validate", "build.json", "--format", "shadcn", "--json");
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /SECRET_KEY/);
});

function publication(t) {
  const p = project(t);
  mkdirSync(join(p.cwd, "r"));
  p.write(
    "regpick.config.mjs",
    "throw new Error('must not evaluate project code when authoring shadcn builds')",
  );
  const item = (name, content = "export const size=12\n", registryDependencies = []) => ({
    name,
    type: "registry:ui",
    registryDependencies,
    files: [{ type: "registry:ui", path: "ui/" + name + ".tsx", content }],
  });
  const build = (items, name = "acme", extra = {}) => {
    const index = items.map(({ files, ...fields }) => ({
      ...fields,
      ...(files && { files: files.map(({ content, ...f }) => f) }),
    }));
    p.write("r/registry.json", { name, homepage: "https://example.org", items: index, ...extra });
    for (const entry of items) p.write("r/" + entry.name + ".json", entry);
  };
  const check = (...args) => {
    p.compare("validate", "r", "--format", "shadcn", ...args);
    return JSON.parse(
      p.run(native, "validate", "r", "--format", "shadcn", "--json", ...args).stdout,
    );
  };
  const pack = (...args) => {
    const call = (cmd, dest) =>
      p.run(...cmd, "pack", "r", dest, "--force", "--format", "shadcn", ...args);
    const js = call([process.execPath, bin], "js.json");
    const rs = call([native], "rs.json");
    assert.equal(js.status, 0, js.stderr + js.stdout);
    assert.equal(rs.status, 0, rs.stderr + rs.stdout);
    assert.deepEqual(readFileSync(join(p.cwd, "rs.json")), readFileSync(join(p.cwd, "js.json")));
    return rs;
  };
  return { ...p, item, build, check, pack };
}

test("shadcn builds validate standalone roots and publish byte-identical selected candidates", (t) => {
  const { write, cwd, run, item, build, check, pack } = publication(t);
  const base = item("button"),
    dialog = item("dialog", 'import "@/registry/style/ui/button"');
  build([dialog, base, item("command", 'export * from "./dialog"', ["dialog"])], "shadcn/ui");
  write("release.json", "previous");
  const blocked = check();
  assert.equal(blocked.status, "issues_found");
  assert.deepEqual(blocked.build.blocked, ["@shadcn/command", "@shadcn/dialog"]);
  assert.equal(run(native, "pack", "r", "--force", "--format", "shadcn").status, 1);
  assert.equal(readFileSync(join(cwd, "release.json"), "utf8"), "previous");
  dialog.registryDependencies = ["@acme/button", "@icons/star"];
  dialog.version = "1.0.0";
  dialog.cssVars = { dark: { z: "black", a: "white" }, light: { fg: "oklch(0.7 0.1 80)" } };
  build([dialog, base, item("invalid", "const a =")]);
  check();
  const selection = ["--select", "@acme/dialog,button"];
  const result = check(...selection);
  assert.equal(result.status, "ok");
  assert.equal(result.componentCount, 2);
  pack(...selection);
  assert.equal(hash(readFileSync(join(cwd, "rs.json"))), result.build.candidateId);
  const old = readFileSync(join(cwd, "r/button.json"));
  assert.equal(
    run(native, "pack", "r", "r/button.json", "--force", "--format", "shadcn", ...selection).status,
    1,
  );
  assert.deepEqual(readFileSync(join(cwd, "r/button.json")), old);
  check("--registry", "@scope", "--select", "@acme/dialog");
  build([item("a", 'import "@/components/ui/button"', ["button", "@icons/star"])]);
  assert.equal(check("--offline").build.externalImports.length, 1);
  pack();
});

test("shadcn builds group cycles, conflicts, missing providers and stale inline artifacts", (t) => {
  const { item, build, write, check, pack, cwd } = publication(t);
  build([
    item("a", "", ["@acme/b"]),
    item("b", "", ["@acme/a"]),
    item("c", "", ["@acme/b"]),
    item("d", "", ["@acme/missing"]),
    item("e", 'import "@/registry/wrong/bad/path"'),
    item("f", "", ["https://example.invalid/PRIVATE"]),
    { ...item("g"), envVars: { PRIVATE: "SECRET" } },
  ]);
  const issues = check();
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE|SECRET/);
  const provider = { ...item("aaa"), dependencies: ["a@^1"], cssVars: { light: { bg: "black" } } };
  const duplicate = {
    ...item("bbb"),
    dependencies: ["a@^2"],
    cssVars: { light: { bg: "red" } },
    files: provider.files,
  };
  build([
    provider,
    duplicate,
    item("c", "", ["@acme/aaa", "@acme/bbb"]),
    item("d", 'import "./aaa"'),
  ]);
  check();
  const pkg = { name: "pkg", type: "registry:item", dependencies: ["react@19"] };
  build([pkg, { name: "collection", type: "registry:item", registryDependencies: ["@acme/pkg"] }]);
  check();
  pack();
  build(
    ["absent", "bad", "different", "file", "graph", "inline", "props", "url", "valid"].map((n) =>
      item(n),
    ),
  );
  rmSync(join(cwd, "r/absent.json"));
  write("r/bad.json", '{"broken":"PRIVATE');
  write("r/different.json", item("another"));
  write("r/file.json", {
    ...item("file"),
    files: [{ path: "stale.tsx", type: "registry:ui", content: "PRIVATE" }],
  });
  write("r/graph.json", item("graph", "", ["@acme/valid"]));
  write("r/inline.json", {
    ...item("inline"),
    files: [{ path: "ui/inline.tsx", type: "registry:ui" }],
  });
  write("r/props.json", { ...item("props"), envVars: { PRIVATE: { value: "PRIVATE" } } });
  write("r/url.json", {
    ...item("url"),
    files: [{ ...item("url").files[0], url: "https://example.org/PRIVATE" }],
  });
  const report = check();
  assert.equal(report.issues.length, 8);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  build([item("normal")]);
  symlinkSync("normal.json", join(cwd, "r/link.json"));
  write("r/registry.json", { name: "acme", items: [item("link")] });
  check();
  for (const props of [
    { items: [] },
    { items: [item("../path")] },
    { items: [item("card"), item("CARD")] },
    { items: [item("registry")] },
    { include: ["other.json"] },
    { pagination: { offset: 0, total: 2, hasMore: true } },
    { name: "Bad Namespace" },
  ]) {
    build([item("ok")], "acme", props);
    assert.equal(check().status, "error");
  }
});

test("validate checks CSS member claims across the entire shadcn registry", (t) => {
  const { write, card, ui, compare, run } = shadcn(t);
  const first = card("1rem"),
    second = { ...ui("side", "export const x = true"), cssVars: { light: { radius: "2rem" } } };
  write("r/side.json", second);
  write("r/registry.json", { items: [first, second] });
  compare("validate", "@team", "--offline");
  const report = JSON.parse(run(native, "validate", "@team", "--offline", "--json").stdout);
  assert.equal(report.status, "issues_found");
  assert.match(report.issues[0].message, /Conflicting cssVars requirements/);
});

function compilerProject(t) {
  const p = project(t);
  const ts = {
    compilerOptions: {
      target: "es2022",
      module: "esnext",
      moduleResolution: "bundler",
      strict: true,
      types: [],
      noCheck: true,
      traceResolution: true,
      incremental: true,
      skipLibCheck: true,
    },
    include: ["src"],
  };
  p.write("tsconfig.json", ts);
  const item = (size) => ({
    name: "button",
    files: [
      { path: "button.ts", target: "src/ui/button.ts", content: "export const size = " + size },
    ],
  });
  p.write("catalog.json", item(40));
  const compiler = () => {
    mkdirSync(join(p.cwd, "node_modules"));
    symlinkSync(
      fileURLToPath(new URL("../../node_modules/typescript", import.meta.url)),
      join(p.cwd, "node_modules/typescript"),
      "junction",
    );
  };
  return { ...p, item, ts, compiler, add: ["add", "catalog.json", "button"] };
}

test("typecheck uses virtual merged bytes, caps diagnostics, suppresses failed plan IDs and never writes", (t) => {
  const { write, cwd, compare, run, item, compiler, add } = compilerProject(t);
  compiler();
  const options = ["--typecheck", "--offline"];
  const before = readdirSync(cwd);
  compare(...add, ...options);
  assert.deepEqual(readdirSync(cwd), before);
  mkdirSync(join(cwd, "src"));
  write(
    "src/app.ts",
    "import {size} from './ui/button'\n" +
      Array.from({ length: 23 }, (_, i) => "const value" + i + ": 'private-literal' = size").join(
        "\n",
      ),
  );
  compare(...add, ...options, "--tsconfig", "tsconfig.json");
  const failed = run(native, ...add, ...options, "--json");
  assert.doesNotMatch(failed.stdout, /private-literal/);
  assert.equal(JSON.parse(failed.stdout).typecheck.diagnostics.length, 20);
  assert.deepEqual(readdirSync(join(cwd, "src")), ["app.ts"]);
  assert.equal(run(native, ...add, "--yes", "--save-base").status, 0);
  compare("update", ...options);
  write("catalog.json", item(41));
  compare("update", ...options);
  assert.equal(JSON.parse(run(native, "update", ...options, "--json").stdout).planId, undefined);
  write("src/app.ts", "import {size} from './ui/button'\nexport const a:number=size\n");
  compare("update", ...options, "--explain");
  const plain = run(native, "update", "--dry-run", "--json");
  const checked = run(native, "update", ...options, "--json");
  assert.equal(JSON.parse(checked.stdout).typecheck.status, "passed");
  assert.equal(JSON.parse(checked.stdout).planId, JSON.parse(plain.stdout).planId);
  assert.equal(readFileSync(join(cwd, "src/ui/button.ts"), "utf8"), item(40).files[0].content);
});

test("incomplete typechecks decline missing compilers, unsafe configs and non-TypeScript plans", (t) => {
  const { write, compare, item, add } = compilerProject(t);
  compare("update", "--typecheck");
  for (const args of [
    [],
    ["--tsconfig", "missing.json"],
    ["--tsconfig", "../other.json"],
    ["--tsconfig", "config.js"],
  ]) {
    compare(...add, "--typecheck", ...args);
  }
  write("catalog.json", { ...item(40), dependencies: ["foo@^2"] });
  compare(...add, "--typecheck");
  write("catalog.json", {
    name: "button",
    files: [
      { target: "src/button.ts", content: "x" },
      { target: "src/button.js", content: "x" },
    ],
  });
  compare(...add, "--typecheck");
  write("catalog.json", { name: "button", files: [{ target: "src/button.css", content: "x" }] });
  compare(...add, "--typecheck");
});

function roster(t) {
  const p = project(t);
  const release = JSON.stringify({
    name: "private-card",
    files: [{ path: "card.ts", target: "card.ts", content: "export const a = 1\n" }],
  });
  const id = hash(release);
  const summary = () => ({
    version: 4,
    bases: "ready",
    typecheck: "passed",
    provenance: { version: 1, plugins: [] },
    candidate: {
      version: 3,
      outcome: "ready",
      candidateId: id,
      components: 1,
      writes: 1,
      merges: 0,
      conflicts: 0,
      missingBases: 0,
      detached: 0,
      packages: 0,
      warnings: 0,
      scope: { components: 1, registries: 1 },
      doctor: { status: "ok", issues: 0, warnings: 0 },
      externalDependencies: [],
    },
  });
  const missing = { project: "Other", owner: "UI", artifact: "absent.json" };
  const app = { project: "Shop", owner: "Web", cwd: "../shop", registry: "catalog.json" };
  mkdirSync(join(p.cwd, "ci"));
  p.write("release.json", release);
  const review = (rows, ...flags) => {
    p.write("ci/projects.json", rows);
    const args = [
      "review",
      "ci/projects.json",
      "--candidate",
      "release.json",
      "--offline",
      ...flags,
    ];
    const js = p.run(process.execPath, bin, ...args);
    const rs = p.run(native, ...args);
    assert.equal(rs.status, js.status, rs.stdout + rs.stderr + js.stderr);
    if (flags.includes("json") && js.stdout)
      assert.deepEqual(JSON.parse(rs.stdout), JSON.parse(js.stdout));
    else assert.equal(rs.stdout, js.stdout);
    if (rs.status !== 1) assert.equal(rs.stderr, js.stderr);
    return rs;
  };
  return { ...p, review, summary, app, missing, release };
}

test("review compares revisions per profile and limits Markdown without hiding totals", (t) => {
  const { write, review, summary, missing } = roster(t);
  const rows = [];
  for (const [i, profile] of ["apps", "apps", "docs", "docs", "one", "two"].entries()) {
    const name = "job-" + i + ".json";
    const s = summary();
    s.provenance.plugins = [{ id: hash("plugin"), revision: hash(i === 0 ? "a" : "b") }];
    s.candidate.externalDependencies = [{ id: hash("ext"), revision: hash(i === 2 ? "v1" : "v2") }];
    s.candidate.scope = { components: 2, registries: 2 };
    if (i === 5) {
      s.candidate.candidateId = hash("wrong");
    }
    write("ci/" + name, s);
    rows.push({
      project: "App | *" + i + "\u202e!",
      owner: "<b>Zoë @team</b>",
      profile,
      artifact: name,
    });
  }
  const result = review([...rows, missing], "--format", "json", "--check");
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).blocked, 4);
  assert.equal(JSON.parse(result.stdout).ready, 1);
  review([...rows, missing]);
  review([rows[4], ...rows.slice(0, 4), missing], "--max-rows", "1", "--check");
  review([rows[4]], "--check", "--format", "json");
});

test("review rejects reused or invalid evidence without forwarding its contents", (t) => {
  const { write, cwd, review, missing, summary, app } = roster(t);
  const job = { project: "First", owner: "One", artifact: "job.json" };
  write("ci/job.json", summary());
  linkSync(join(cwd, "ci/job.json"), join(cwd, "ci/alias.json"));
  for (const artifact of ["job.json", "alias.json", "x/../job.json"]) {
    const result = review([app, job, { ...missing, artifact }], "--format", "json");
    assert.match(result.stderr, /Duplicate artifact at row 3/);
  }
  write("ci/other.json", summary());
  assert.equal(review([job, { ...missing, artifact: "other.json" }], "--check").status, 0);
  const malformed = [
    { version: 3, name: "secret-value" },
    '{"key":"x","\\u006bey":"secret-value"}',
    "{",
    null,
  ];
  for (const value of malformed) {
    write("ci/job.json", value);
    const report = review([missing, job], "--format", "json", "--check");
    assert.doesNotMatch(report.stderr + report.stdout, /secret-value|job.json|absent.json/);
  }
  for (const change of [
    (s) => (s.candidate.merges = 10),
    (s) => (s.candidate.doctor.issues = 1),
    (s) => (s.candidate.scope.components = 0),
    (s) => (s.candidate.externalDependencies = [{ id: "x", revision: null }]),
    (s) => (s.provenance.plugins = Array(2).fill({ id: hash("plug"), revision: hash("v") })),
    (s) => delete s.provenance,
    (s) => (s.candidate.candidateId = null),
    (s) => (s.candidate.warnings = 2 ** 53),
    (s) => (s.candidate.outcome = "current"),
  ]) {
    const invalid = summary();
    change(invalid);
    write("ci/job.json", invalid);
    const result = review([job], "--format", "json", "--check");
    assert.equal(JSON.parse(result.stdout).incomplete, 1);
  }
  for (const rows of [[], [job, job], [{ ...job, unknown: true }], [{ ...job, cwd: "private" }]]) {
    assert.equal(review(rows).status, 1);
  }
});

test("review checks local projects against the candidate and committed portable originals", (t) => {
  const { write, cwd, review, app, missing, release, run } = roster(t);
  mkdirSync(join(cwd, "shop"));
  write("shop/catalog.json", release);
  assert.equal(
    run(
      native,
      "add",
      "catalog.json",
      "private-card",
      "--offline",
      "--yes",
      "--portable",
      "--cwd",
      "shop",
    ).status,
    0,
  );
  const before = readFileSync(join(cwd, "shop/regpick.lock.json"));
  const check = (...rows) => JSON.parse(review(rows, "--format", "json", "--check").stdout);
  assert.equal(check(missing, app).rows[1].status, "current");
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    ["-c", "user.name=Tester", "-c", "user.email=test@example.com", "commit", "-qm", "init"],
  ]) {
    assert.equal(run("git", "-C", "shop", ...args).status, 0);
  }
  assert.equal(check(app).ok, true);
  const next = JSON.parse(release);
  next.files[0].content = "export const a = 2\n";
  write("release.json", next);
  check(app);
  write("shop/card.ts", "export const a = 3\n");
  assert.equal(check(app).rows[0].status, "conflict");
  assert.deepEqual(readFileSync(join(cwd, "shop/regpick.lock.json")), before);
  write("shop/regpick.config.json", {
    registry: { sources: { ui: "./catalog.json", alias: "catalog.json" } },
  });
  const duplicate = review(
    [
      { ...app, registry: "ui" },
      { ...app, project: "Other", registry: "alias" },
    ],
    "--format",
    "json",
  );
  assert.match(duplicate.stderr, /Duplicate checkout and registry at row 2/);
  write("release.json", { name: "other", files: [] });
  const failed = review([app], "--format", "json", "--check");
  assert.doesNotMatch(failed.stdout + failed.stderr, /catalog|private-card|card\.ts/);
});
