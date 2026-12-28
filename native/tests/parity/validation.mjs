import assert from "node:assert/strict";
import { test } from "node:test";
import { native, project } from "./project.mjs";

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
