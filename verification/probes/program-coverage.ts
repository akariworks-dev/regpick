// Compare the checked update with a fresh tsc process after a disposable
// installation. An excluded global declaration must not hide TS2304.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRegpick } from "../../src/config.js";
import { summarizeUpdate } from "../../src/review.js";
import { withProject } from "./project.js";

const selections = ["files", "include", "exclude", "inherited"] as const;
const routes = ["omitted", "listed", "reference", "import"] as const;
const values = ["valid", "invalid"] as const;
type Selection = (typeof selections)[number];
type Route = (typeof routes)[number];
type Value = (typeof values)[number];
const native = process.env.REGPICK_TEST_TYPESCRIPT_7;
const compiler = resolve(native || "node_modules/typescript");
const meta = JSON.parse(await readFile(join(compiler, "package.json"), "utf8"));
assert.equal(meta.name, "typescript");
if (native) assert.equal(meta.version, "7.0.2");
console.log("Checking program coverage with TypeScript " + meta.version);
const registry = "registry.json";
const component = "src/ui/card.ts";
const file = (path: string, content: string) => ({ path, target: path, content });

function roots(selection: Selection, listed: boolean) {
  switch (selection) {
    case "files":
      return { files: listed ? ["src/app.ts", "types/card.d.ts"] : ["src/app.ts"] };
    case "include":
      return { include: listed ? ["src", "types"] : ["src"] };
    case "exclude":
      return { include: ["src", "types"], exclude: listed ? ["types/private"] : ["types"] };
    case "inherited":
      return { extends: "./base.json" };
  }
}

function compile(cwd: string, provider: string) {
  const cmd = spawnSync(
    process.execPath,
    [
      join(compiler, "bin/tsc"),
      "--noEmit",
      "--noCheck",
      "false",
      "--listFiles",
      "--pretty",
      "false",
    ],
    { cwd, encoding: "utf8", timeout: 30000 },
  );
  assert.ifError(cmd.error);
  assert.equal(cmd.stderr, "");
  const codes = [...cmd.stdout.matchAll(/error TS(\d+):/g)].map((m) => Number(m[1]));
  assert(codes.length ? cmd.status === 1 || cmd.status === 2 : cmd.status === 0, cmd.stdout);
  const files = cmd.stdout.split(/\r?\n/).map((line) => resolve(cwd, line));
  assert(files.includes(join(cwd, component)));
  return { included: files.includes(join(cwd, provider)), codes };
}

async function observe(selection: Selection, route: Route, value: Value) {
  return withProject(
    [selection, route, value].join(" "),
    async ({ cwd, project, commit, write, read }) => {
      await mkdir(join(cwd, "node_modules"));
      await symlink(compiler, join(cwd, "node_modules/typescript"), "junction");
      const listed = route === "listed";
      const options = {
        target: "es2022",
        module: "esnext",
        moduleResolution: "bundler",
        types: [],
        lib: ["es5"],
        strict: true,
        skipLibCheck: true,
        noCheck: true,
      };
      await write("base.json", JSON.stringify(roots("include", listed)));
      await write(
        "tsconfig.json",
        JSON.stringify({ compilerOptions: options, ...roots(selection, listed) }),
      );
      const original = file(component, "export const size: number = 40;\n");
      await write(registry, JSON.stringify({ name: "card", files: [original] }));
      const add = await project.plan({ kind: "add", registry, components: ["card"] });
      assert(add.status === "ready", JSON.stringify(add));
      await commit(add.ref);
      await write("src/app.ts", 'export {size} from "./ui/card";\n');
      const imported = route === "import";
      const prefix = imported
        ? 'import type {CardSize} from "../../types/card";\n'
        : route === "reference"
          ? '/// <reference path="../../types/card.d.ts" />\n'
          : "";
      const proposal = file(component, prefix + "export const size: CardSize = 44;\n");
      const declaration = file(
        imported ? "types/card.ts" : "types/card.d.ts",
        (imported ? "export " : "") +
          "type CardSize = " +
          (value === "valid" ? "number" : "string") +
          ";\n",
      );
      await write(registry, JSON.stringify({ name: "card", files: [proposal, declaration] }));
      const before = await read("regpick.lock.json");
      const plan = await project.plan({ kind: "update" });
      assert(plan.status === "ready", JSON.stringify(plan));
      const checked = await createRegpick({ cwd, offline: true }).planUpdate({ typecheck: true });
      assert(checked.status === "updates_available" && checked.typecheck, JSON.stringify(checked));
      const review = summarizeUpdate(checked);
      const report = checked.typecheck;
      assert.notEqual(report.status, "no_changes");
      if (report.status === "passed" || report.status === "failed")
        assert.equal(report.checkedFiles, 2);
      assert.equal(await read("regpick.lock.json"), before);
      assert.equal(await read(component), original.content);
      assert(!(await readdir(cwd)).includes("types"));
      // Only the independent control plan is applied, even when the preview
      // under test correctly withholds its approval token.
      await commit(plan.ref);
      assert.equal(await read(component), proposal.content);
      assert.equal(await read(declaration.path), declaration.content);
      const result = compile(cwd, declaration.path);
      assert.equal(result.included, route !== "omitted");
      assert.deepEqual(result.codes, !result.included ? [2304] : value === "valid" ? [] : [2322]);
      return {
        status: String(report.status),
        previewCodes:
          "diagnostics" in report ? report.diagnostics.map((d) => d.code).join(",") : "",
        token:
          checked.planId === undefined
            ? "none"
            : checked.planId === plan.ref.planId
              ? "same"
              : "different",
        review: String(review.outcome),
        included: result.included,
        actualCodes: result.codes.join(","),
      };
    },
  );
}
type Outcome = Awaited<ReturnType<typeof observe>>;
export const coverage: Record<string, Record<string, Record<string, Outcome>>> = {};
for (const selection of selections) {
  coverage[selection] = {};
  for (const route of routes) {
    const cases: Record<string, Outcome> = {};
    for (const value of values) cases[value] = await observe(selection, route, value);
    coverage[selection][route] = cases;
  }
}
