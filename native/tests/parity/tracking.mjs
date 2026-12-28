import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project, hash, fixtureServer } from "./project.mjs";

function commit(run) {
  const git = (...args) => {
    const cmd = run(
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.autocrlf=false",
      ...args,
    );
    assert.equal(cmd.status, 0, cmd.stderr);
    return cmd.stdout.trim();
  };
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "originals");
  return git("rev-parse", "HEAD");
}

test("track verifies every original in Git and never mutates code, manifests or packages", (t) => {
  const { write, cwd, run, compare } = project(t);
  const original = "export const first = 1;\n";
  const local = "export const first = 42;\n";
  write("lib.json", [
    { name: "a", files: [{ target: "a.ts", content: original }], dependencies: ["uninstalled@^2"] },
    { name: "b", files: [{ target: "b.ts", content: "export {};" }] },
  ]);
  write("a.ts", original);
  write("package.json", { name: "fixture" });
  const head = commit(run);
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
  assert.equal(lock.components.a.trackedFrom, head);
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
  write("regpick.config.json", { resolve: { targets: { "registry:file": "old" } } });
  write("lib.json", [{ name: "a", files: [{ path: "original.ts" }] }]);
  mkdirSync(join(cwd, "old"));
  write("old/original.ts", "export const x=1;");
  write("original.ts", "export const x=1;");
  commit(run);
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

test(
  "SIGTERM reaps Git during revision, tree and batch reads before releasing the writer",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    for (const stop of ["rev-parse", "ls-tree", "cat-file"]) {
      const { cwd, write } = project(t);
      const oid = "1".repeat(40);
      write("lib.json", { name: "view", files: [{ target: "view.ts", content: "x" }] });
      write("view.ts", "x");
      write(
        "git",
        [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const oid = " + JSON.stringify(oid) + ";",
          "const args = process.argv.slice(2);",
          "if (args.includes(" + JSON.stringify(stop) + ")) {",
          "  if (!fs.existsSync('.regpick-lock')) process.exit(90);",
          "  fs.writeFileSync('ready', String(process.pid));",
          "  process.kill(process.ppid, 'SIGTERM');",
          "  setTimeout(() => fs.writeFileSync('late', 'not cancelled'), 3000);",
          "} else if (args.includes('rev-parse')) console.log(oid);",
          "else if (args.includes('ls-tree')) process.stdout.write('100644 blob ' + oid + '\\tlib.json\\0');",
          "else process.exit(91);",
        ].join("\n"),
      );
      chmodSync(join(cwd, "git"), 0o755);
      const child = await promisify(execFile)(
        native,
        ["track", "lib.json", "view", "--from", "HEAD", "--yes"],
        {
          cwd,
          timeout: 8000,
          killSignal: "SIGKILL",
          env: { ...process.env, PATH: cwd + ":" + process.env.PATH },
        },
      ).catch((e) => e);
      assert.equal(child.code, 1, child.stderr);
      assert.match(child.stderr, /Operation cancelled/);
      const pid = Number(readFileSync(join(cwd, "ready"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      for (const name of ["late", ".regpick-lock", ".regpick-journal.json", "regpick.lock.json"]) {
        assert.equal(existsSync(join(cwd, name)), false, stop + " " + name);
      }
      assert.equal(readFileSync(join(cwd, "view.ts"), "utf8"), "x");
    }
  },
);

test("tracking remote file bodies streams Git blobs without nesting Tokio runtimes", async (t) => {
  const { cwd, write, run } = project(t);
  const a = "//" + "a".repeat(150000) + "\n";
  const b = "//" + "b".repeat(65534);
  write("a.ts", a);
  write("b.ts", b);
  const head = commit(run);
  write("a.ts", "local");
  const url = await fixtureServer(t, (req, res) => {
    if (req.url === "/registry.json")
      return res.end(
        JSON.stringify({
          items: [
            {
              name: "a",
              files: [
                { path: "a.ts", target: "a.ts" },
                { path: "b.ts", target: "b.ts" },
              ],
            },
          ],
        }),
      );
    res.end(req.url === "/a.ts" ? a : b);
  });
  const args = ["track", url + "/registry.json", "a", "--from", head, "--portable"];
  const read = async (cmd, ...flags) => {
    const { stdout } = await promisify(execFile)(cmd, flags, {
      cwd,
      timeout: 12000,
      env: { ...process.env, REGPICK_CACHE_DIR: join(cwd, "..", "cache") },
    });
    return stdout;
  };
  assert.deepEqual(
    JSON.parse(await read(native, ...args, "--diff", "--json")),
    JSON.parse(await read(process.execPath, bin, ...args, "--diff", "--json")),
  );
  await read(native, ...args, "--yes");
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), "local");
  for (const original of [a, b])
    assert.equal(readFileSync(join(cwd, ".regpick", "bases", hash(original)), "utf8"), original);
});
