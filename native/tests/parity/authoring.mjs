import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bin, native, project } from "./project.mjs";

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
