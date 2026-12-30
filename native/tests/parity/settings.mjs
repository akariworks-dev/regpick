import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { project, native, bin } from "./project.mjs";
const config = "regpick.config.json";
const read = (cwd, file = config) => readFileSync(join(cwd, file), "utf8");

test("registry aliases are local, previews are private, and installed components keep their source", (t) => {
  const { write, cwd, run, compare } = project(t);
  const change = ["registry", "add", "team.ui", "./registry.json"];
  write("registry.json", {
    name: "button",
    files: [{ target: "button.ts", content: "export {};" }],
  });
  assert.match(run(native, ...change, "--dry-run", "--yes").stdout, /Preview only/);
  assert.match(run(native, ...change).stderr, /--yes/);
  assert.equal(existsSync(join(cwd, config)), false);
  assert.equal(run(native, ...change, "--yes").status, 0);
  assert.deepEqual(JSON.parse(read(cwd)), {
    registry: { sources: { "team.ui": "./registry.json" } },
  });
  assert.match(run(native, ...change, "--yes").stderr, /already exists/);
  assert.match(run(native, "registry", "get", "team.ui").stdout, /\.\/registry\.json/);
  compare("list", "team.ui");
  assert.equal(run(native, "add", "team.ui", "button", "--yes").status, 0);
  const lock = read(cwd, "regpick.lock.json");
  assert.equal(run(native, "registry", "set", "team.ui", "./other.json", "--yes").status, 0);
  assert.equal(run(native, "registry", "remove", "team.ui", "--yes").status, 0);
  assert.equal(read(cwd, "regpick.lock.json"), lock);
  assert.equal(read(cwd, "button.ts"), "export {};");
  write(config, {
    registry: { sources: { ui: "https://user:PRIVATE@example.com/lib?token=SECRET" } },
    plugins: ["https://user:PRIVATE@example.com/mod#SECRET"],
  });
  for (const command of [
    ["config"],
    ["registry"],
    ["registry", "get", "ui"],
    ["config", "get", "plugins"],
    ["registry", "set", "ui", "https://example.com/v?token=SECRET", "--dry-run"],
  ]) {
    const result = run(native, ...command);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /example.com/);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE|SECRET/);
  }
});

test("config edits preserve inherited settings and match npm bytes for generated module wrappers", (t) => {
  for (const ext of ["mjs", "ts", "cjs"]) {
    const rust = project(t),
      node = project(t);
    for (const p of [rust, node]) {
      if (ext === "ts") p.write("tsconfig.json", {});
      if (ext === "cjs") p.write("package.json", { type: "commonjs" });
      p.write("../regpick.config.json", { registry: { sources: { ui: "./inherited" } } });
    }
    for (const change of [
      ["init"],
      ["config", "set", "registry.preferManifestTarget", "false"],
      ["config", "set", "install.overwritePolicy", "skip"],
      ["config", "unset", "install.overwritePolicy"],
      ["registry", "add", "team.ui", "./registry.json"],
    ]) {
      const expected = node.run(process.execPath, bin, ...change, "--yes");
      const actual = rust.run(native, ...change, "--yes");
      assert.equal(expected.status, 0, expected.stderr);
      assert.equal(actual.status, 0, actual.stderr);
      const file = "regpick.config." + ext;
      assert.equal(read(rust.cwd, file), read(node.cwd, file));
    }
    assert.match(rust.run(native, "config", "get", "install.overwritePolicy").stdout, /"prompt"/);
    assert.match(rust.run(native, "registry", "remove", "ui", "--yes").stderr, /No local override/);
    assert.match(
      rust.run(native, "registry", "add", "ui", "./x", "--yes").stderr,
      /already exists/,
    );
  }
  const { cwd, write, run } = project(t);
  write(
    "package.json",
    '{"foreign":1,"foreign":2,"regpick":{"install":{"packageManager":"pnpm"}}}',
  );
  assert.equal(run(native, "config", "set", "install.packageManager", "npm", "--yes").status, 0);
  assert.deepEqual(JSON.parse(read(cwd)), { install: { packageManager: "npm" } });
  assert.equal(run(native, "config", "unset", "install.packageManager", "--yes").status, 0);
  assert.match(run(native, "config", "get", "install.packageManager").stdout, /"pnpm"/);
  const literal =
    'export default {\r\n\t"plugins": ["./local.mjs"],\r\n\t"resolve": {"aliases":{"@":"src"}}\r\n};\r\n';
  unlinkSync(join(cwd, config));
  write("regpick.config.ts", literal);
  assert.equal(run(native, "registry", "add", "ui", "./ui", "--yes").status, 0);
  const edited = read(cwd, "regpick.config.ts");
  assert.doesNotMatch(edited, /(?<!\r)\n/);
  assert.ok(edited.startsWith(literal.slice(0, -6)));
  assert.deepEqual(JSON.parse(edited.slice("export default ".length, -3)).registry, {
    sources: { ui: "./ui" },
  });
});

test("settings refuse code evaluation, ambiguous inputs, unsafe URLs and pending recovery", (t) => {
  const { cwd, write, run } = project(t);
  const edit = () => run(native, "registry", "add", "ui", "./ui", "--yes");
  for (const args of [
    ["registry", "add", "__proto__", "x"],
    ["registry", "add", "constructor", "x"],
    ["registry", "set", "x", "https://user:SECRET@host"],
    ["registry", "add", "ui", "HTTPS:host"],
    ["config", "set", "install.allowOutsideProject", "true"],
    ["config", "set", "install.overwritePolicy", "force"],
    ["config", "set", "registry.preferManifestTarget", "yes"],
    ["config", "get", "install"],
  ]) {
    const result = run(native, ...args, "--yes");
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /SECRET/);
    assert.equal(existsSync(join(cwd, config)), false);
  }
  const code = "import fs from 'node:fs'; fs.writeFileSync('executed','');export default {};";
  write("regpick.config.mjs", code);
  assert.match(edit().stderr, /Cannot safely edit/);
  assert.equal(existsSync(join(cwd, "executed")), false);
  write(config, '{"install":{},"\\u0069nstall":{}}');
  assert.match(edit().stderr, /Multiple local/);
  unlinkSync(join(cwd, "regpick.config.mjs"));
  assert.match(edit().stderr, /unique keys/);
  if (process.platform !== "win32") {
    unlinkSync(join(cwd, config));
    write("target.json", "{}");
    symlinkSync(join(cwd, "target.json"), join(cwd, config));
    assert.match(edit().stderr, /symlinks/);
    assert.equal(read(cwd, "target.json"), "{}");
  }
  write(".regpick-journal.json", "pending");
  assert.match(edit().stderr, /pending operation/);
  assert.equal(read(cwd, ".regpick-journal.json"), "pending");
});
