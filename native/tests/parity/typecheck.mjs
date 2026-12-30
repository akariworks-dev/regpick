import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { native, project } from "./project.mjs";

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
      fileURLToPath(new URL("../../../node_modules/typescript", import.meta.url)),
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

test("typecheck stays inside the project even after opting into external files", (t) => {
  const { write, cwd, compare, run, add, compiler } = compilerProject(t);
  compiler();
  const outside = join(cwd, "../sibling");
  mkdirSync(outside);
  symlinkSync(outside, join(cwd, "src"), "junction");
  write("regpick.config.json", { install: { allowOutsideProject: true } });
  compare(...add, "--typecheck");
  const { typecheck } = JSON.parse(run(native, ...add, "--json", "--typecheck").stdout);
  assert.equal(typecheck.status, "incomplete");
  assert.match(typecheck.reason, /inside the project/);
  assert.deepEqual(readdirSync(outside), []);
});
