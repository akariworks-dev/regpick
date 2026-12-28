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

test("grouped transitive validation preserves import order and prunes consumers with another provider", (t) => {
  const { write, compare, run } = project(t);
  const names = Array.from({ length: 64 }, (_, i) => "item" + i);
  const item = (i, deps, imports = []) => ({
    name: names[i],
    registryDependencies: deps.map((x) => names[x]),
    files: [
      {
        target: "lib/" + names[i] + ".ts",
        content: imports.map((name) => "import './" + name + ".js';\n").join("") + "export {};\n",
      },
    ],
  });
  const graph = names.map((name, i) => {
    if (i < 3) return item(i, []);
    const deps = i % 4 === 0 ? [i - 1, 1] : i % 4 === 1 ? [i - 2, 0] : [i - 2, i - 3];
    return item(i, [...new Set(deps)], ["item0", "absent", "item1", "item2", "either"]);
  });
  graph[0].files.push({ target: "lib/either.ts", content: "export {}" });
  graph[2].files.push({ target: "lib/either.tsx", content: "export {}" });
  // A tiny independent oracle enumerates each root's install closure.
  const dependencies = new Map();
  for (const node of graph) {
    const installed = new Set([node.name]);
    for (const dep of node.registryDependencies)
      for (const child of dependencies.get(dep)) installed.add(child);
    dependencies.set(node.name, installed);
  }
  graph.reverse();
  write("lib.json", graph);
  compare("validate", "lib.json");
  const issues = JSON.parse(run(native, "validate", "lib.json", "--json").stdout).issues;
  const expected = [];
  for (const node of graph) {
    if (!node.registryDependencies.length) continue;
    for (const name of ["item0", "absent", "item1", "item2", "either"]) {
      const providers = name === "either" ? ["item0", "item2"] : [name];
      if (providers.some((p) => dependencies.get(node.name).has(p))) continue;
      const affected = names
        .filter(
          (root) =>
            dependencies.get(root).has(node.name) &&
            !providers.some((p) => dependencies.get(root).has(p)),
        )
        .sort();
      expected.push([node.name, "./" + name + ".js", affected]);
    }
  }
  assert.ok(expected.length >= 60);
  assert.deepEqual(
    issues.map((x) => [x.component, x.specifier, x.affected]),
    expected,
  );
});
