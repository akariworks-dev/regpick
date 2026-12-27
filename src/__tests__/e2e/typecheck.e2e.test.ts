import { execa } from "execa";
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { createRegpick, openProject } from "@/config.js";
import { summarizeUpdate } from "@/review.js";
import { readResult } from "../helpers/jsonResult.js";

const bin = path.resolve("bin/regpick.js");
const request = { registry: "catalog.json", components: ["button"] };
const add = ["add", request.registry, "button"];
let cwd: string;
const client = () => createRegpick({ cwd, offline: true });
const write = (name: string, value: unknown) =>
  writeFile(path.join(cwd, name), typeof value === "string" ? value : JSON.stringify(value));
const catalog = (size: number) => ({
  name: "button",
  files: [
    { path: "button.ts", target: "src/ui/button.ts", content: "export const size = " + size },
  ],
});
const config = {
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
async function compiler() {
  await mkdir(path.join(cwd, "node_modules"));
  await symlink(
    path.resolve("node_modules/typescript"),
    path.join(cwd, "node_modules/typescript"),
    "junction",
  );
}
async function preview(args: string[], code: number) {
  const { stdout, stderr, exitCode } = await execa(
    process.execPath,
    [bin, ...args, "--offline", "--json", "--typecheck"],
    { cwd, reject: false, timeout: 20000 },
  );
  expect(exitCode, stderr || stdout).toBe(code);
  return readResult(stdout);
}

beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "regpick types "));
  await write(request.registry, catalog(40));
  await write("tsconfig.json", config);
  return () => rm(cwd, { force: true, recursive: true });
});

it("checks new files and existing consumers without emitting or disclosing source literals", async () => {
  await compiler();
  const before = await readdir(cwd);
  const added = await preview([...add, "--yes"], 0);
  expect(added.typecheck).toEqual({
    status: "passed",
    checkedFiles: 1,
    diagnosticCount: 0,
    diagnostics: [],
  });
  expect(await client().plan({ ...request, typecheck: true })).toEqual(added);
  expect(await readdir(cwd)).toEqual(before);
  await mkdir(path.join(cwd, "src"));
  const body = Array.from(
    { length: 23 },
    (_, i) => "const value" + i + ": 'private-literal' = size",
  ).join("\n");
  await write("src/app.ts", "import {size} from './ui/button'\n" + body);
  const failed = await preview([...add, "--tsconfig", "tsconfig.json"], 1);
  expect(failed.typecheck).toMatchObject({ status: "failed", diagnosticCount: 23 });
  expect(failed.typecheck.diagnostics).toHaveLength(20);
  expect(failed.typecheck.diagnostics[0]).toEqual({
    code: 2322,
    file: "src/app.ts",
    line: 2,
    column: 7,
  });
  expect(JSON.stringify(failed)).not.toContain("private-literal");
  expect(JSON.stringify(failed.typecheck)).not.toContain(cwd);
  expect(await readdir(path.join(cwd, "src"))).toEqual(["app.ts"]);
}, 30000);

it("withholds approval when an excluded global declaration would mask a missing type", async () => {
  await compiler();
  await execa(process.execPath, [bin, ...add, "--offline", "--yes"], { cwd });
  const sdk = client();
  const button = "src/ui/button.ts";
  const declaration = {
    path: "types/button.d.ts",
    target: "types/button.d.ts",
    content: "type ButtonSize = number;\n",
  };
  const next = catalog(44);
  next.files[0].content = "export const size: ButtonSize = 44;\n";
  next.files.push(declaration);
  await write(request.registry, next);
  const lock = await readFile(path.join(cwd, "regpick.lock.json"));
  const original = await readFile(path.join(cwd, button), "utf8");
  const blocked = await preview(["update", "--yes"], 1);
  expect(blocked.typecheck).toMatchObject({
    status: "incomplete",
    reason: expect.stringMatching(/covers every/),
  });
  expect(blocked).not.toHaveProperty("planId");
  expect(await sdk.planUpdate({ typecheck: true })).toEqual(blocked);
  expect(summarizeUpdate(blocked).outcome).toBe("not_checked");

  // An import and a triple-slash reference can reach files outside the root list.
  await write("src/app.ts", 'export {size} from "./ui/button";\n');
  await write("tsconfig.json", {
    compilerOptions: config.compilerOptions,
    files: ["src/app.ts"],
    exclude: ["src/ui", "types"],
  });
  next.files[0].content =
    '/// <reference path="../../types/button.d.ts" />\n' + next.files[0].content;
  await write(request.registry, next);
  const valid = await preview(["update", "--yes"], 0);
  expect(valid.typecheck).toMatchObject({ status: "passed", checkedFiles: 2 });
  expect(valid.planId).toMatch(/^[a-f0-9]{64}$/);
  expect(await sdk.planUpdate({ typecheck: true })).toEqual(valid);
  expect(await readFile(path.join(cwd, "regpick.lock.json"))).toEqual(lock);
  expect(await readFile(path.join(cwd, button), "utf8")).toBe(original);
  expect(await readdir(cwd)).not.toContain("types");
}, 30000);

it("preserves successful plan IDs and withholds failed or incomplete plans from review", async () => {
  await compiler();
  await execa(process.execPath, [bin, ...add, "--offline", "--yes"], { cwd });
  const sdk = client();
  const clean = await sdk.planUpdate({ typecheck: true });
  expect(clean).toMatchObject({ typecheck: { status: "no_changes" } });
  expect(summarizeUpdate(clean).outcome).toBe("current");
  await write(request.registry, catalog(44));
  const ordinary = await sdk.planUpdate();
  expect(ordinary).not.toHaveProperty("typecheck");
  expect(ordinary).toHaveProperty("planId");
  const checked = await sdk.planUpdate({ typecheck: "tsconfig.json" });
  expect(checked).toMatchObject(ordinary);
  expect(checked).toMatchObject({ typecheck: { status: "passed" } });
  expect(summarizeUpdate(checked).outcome).toBe("ready");
  expect(
    summarizeUpdate({
      ...checked,
      typecheck: {
        status: "passed",
        checkedFiles: 1,
        diagnosticCount: 1,
        diagnostics: [{ code: 2322 }],
      },
    }).outcome,
  ).toBe("not_checked");
  const partial = await sdk.planUpdate({ typecheck: "../outside.json" });
  expect(partial).toMatchObject({ typecheck: { status: "incomplete" } });
  expect(partial).not.toHaveProperty("planId");
  expect(summarizeUpdate(partial).outcome).toBe("not_checked");
  await write("src/app.ts", "import {size} from './ui/button'\nconst wanted: 40 = size");
  const failed = await preview(["update"], 1);
  expect(await sdk.planUpdate({ typecheck: true })).toEqual(failed);
  expect(failed.typecheck.status).toBe("failed");
  expect(failed).not.toHaveProperty("planId");
  expect(summarizeUpdate(failed).outcome).toBe("failed");
  await write("candidate.json", catalog(48));
  const candidate = await openProject({ cwd, offline: true }).previewCandidate({
    registry: request.registry,
    candidate: "candidate.json",
    typecheck: true,
  });
  expect(candidate).toMatchObject({ typecheck: { status: "failed" } });
}, 30000);

it("checks update consumers through directory and file links but keeps hard links separate", async () => {
  await compiler();
  await execa(process.execPath, [bin, ...add, "--offline", "--yes"], { cwd });
  const file = path.join(cwd, "src/ui/button.ts");
  await symlink(path.dirname(file), path.join(cwd, "linked"), "junction");
  await symlink(file, path.join(cwd, "alias.ts"), "file");
  await link(file, path.join(cwd, "copy.ts"));
  await write(request.registry, catalog(44));
  const sdk = client();
  const check = () => sdk.planUpdate({ typecheck: true });
  for (const name of ["linked/button", "alias"]) {
    await write("src/app.ts", "import {size} from '../" + name + "'\nconst wanted: 40 = size");
    const result = await check();
    expect(result).toMatchObject({
      typecheck: { status: "failed", diagnostics: [{ code: 2322, file: "src/app.ts" }] },
    });
    expect(result).not.toHaveProperty("planId");
  }
  await write("src/app.ts", "import {size} from '../copy'\nconst wanted: 40 = size");
  expect(await check()).toMatchObject({ typecheck: { status: "passed", checkedFiles: 1 } });
  expect(await readFile(file, "utf8")).toBe(catalog(40).files[0].content);
}, 30000);

it("uses the tsconfig root once for a global script written through an alias", async () => {
  await compiler();
  await mkdir(path.join(cwd, "src"));
  await symlink(path.join(cwd, "src"), path.join(cwd, "linked"), "junction");
  await write("src/app.ts", '/// <reference path="./globals.ts" />\nconst wanted: 44 = size');
  await write(request.registry, {
    name: "button",
    files: [{ path: "globals.ts", target: "linked/globals.ts", content: "const size = 44" }],
  });
  const check = () => client().plan({ ...request, overwrite: true, typecheck: true });
  const expected = { typecheck: { status: "passed", checkedFiles: 1 } };
  expect(await check()).toMatchObject(expected);
  expect(await readdir(path.join(cwd, "src"))).toEqual(["app.ts"]);
  await write("src/globals.ts", "const size = 40");
  expect(await check()).toMatchObject(expected);
}, 15000);

it("keeps the in-memory check inside the project even with external installs enabled", async () => {
  await compiler();
  const app = path.join(cwd, "app");
  const outside = path.join(cwd, "outside");
  await mkdir(app);
  await mkdir(outside);
  await symlink(outside, path.join(app, "src"), "junction");
  await write("app/regpick.config.json", { install: { allowOutsideProject: true } });
  await write("app/tsconfig.json", config);
  await write("app/" + request.registry, catalog(40));
  const result = await createRegpick({ cwd: app, offline: true }).plan({
    ...request,
    typecheck: true,
  });
  expect(result).toMatchObject({
    typecheck: { status: "incomplete", reason: expect.stringMatching(/inside the project/) },
  });
  expect(await readdir(outside)).toEqual([]);
});

it("reports a version-only TypeScript API without approving a plan or invoking tsc", async () => {
  const dir = "node_modules/typescript";
  await mkdir(path.join(cwd, dir), { recursive: true });
  await write(dir + "/package.json", { main: "index.cjs", bin: { tsc: "tsc.cjs" } });
  await write(dir + "/index.cjs", 'module.exports = { version: "7.0.2" };');
  await write(dir + "/tsc.cjs", 'require("node:fs").writeFileSync("invoked", "unexpected");');
  const before = await readdir(cwd);
  const result = await preview([...add, "--yes"], 1);
  expect(result.typecheck).toMatchObject({
    status: "incomplete",
    reason: expect.stringMatching(/createProgram.*tsc --noEmit/),
  });
  expect(result).not.toHaveProperty("planId");
  expect(await client().plan({ ...request, typecheck: true })).toEqual(result);
  expect(await readdir(cwd)).toEqual(before);
});

it("isolates failed native compiler launches without returning their output or a plan ID", async () => {
  const dir = "node_modules/typescript";
  await mkdir(path.join(cwd, dir), { recursive: true });
  await write(dir + "/package.json", {
    name: "typescript",
    version: "7.0.2",
    exports: { ".": "./version.cjs", "./unstable/async": "./native.cjs" },
  });
  await write(dir + "/version.cjs", 'module.exports={version:"7.0.2"};');
  await write(dir + "/native.cjs", 'console.error("private-stderr");throw Error("private-path");');
  await execa(process.execPath, [bin, ...add, "--offline", "--yes"], { cwd });
  await write(request.registry, catalog(44));
  const before = await readFile(path.join(cwd, "regpick.lock.json"));
  const { exitCode, stdout, stderr } = await execa(
    process.execPath,
    [bin, "update", "--typecheck", "--offline", "--yes", "--json"],
    { cwd, reject: false },
  );
  expect(exitCode).toBe(1);
  expect(stderr).toBe("");
  expect(stdout).not.toContain("private-");
  const result = readResult(stdout);
  expect(result.typecheck).toMatchObject({
    status: "incomplete",
    reason: expect.stringMatching(/TypeScript 7/),
  });
  expect(result).not.toHaveProperty("planId");
  expect(await client().planUpdate({ typecheck: true })).toEqual(result);
  expect(await readFile(path.join(cwd, "regpick.lock.json"))).toEqual(before);
  expect(await readFile(path.join(cwd, "src/ui/button.ts"), "utf8")).toBe(
    catalog(40).files[0].content,
  );
}, 15000);

it("reports unsupported plans, compiler and config failures without falling back to an unchecked pass", async () => {
  const sdk = client();
  const check = () => sdk.plan({ ...request, typecheck: true });
  expect(await check()).toMatchObject({
    typecheck: { status: "incomplete", reason: expect.stringMatching(/Install TypeScript/) },
  });
  expect(await sdk.plan({ ...request, typecheck: false })).not.toHaveProperty("typecheck");
  await compiler();
  await write("tsconfig.json", "{");
  expect(await check()).toMatchObject({
    typecheck: { status: "incomplete", reason: expect.stringMatching(/Invalid/) },
  });
  await write("tsconfig.json", { ...config, references: [{ path: "./other" }] });
  expect(await check()).toMatchObject({
    typecheck: { status: "incomplete", reason: expect.stringMatching(/references/) },
  });
  await write(request.registry, { ...catalog(40), dependencies: ["react"] });
  expect(await check()).toMatchObject({
    typecheck: { status: "incomplete", reason: expect.stringMatching(/dependencies/) },
  });
  await write(request.registry, {
    ...catalog(40),
    files: [{ path: "a.js", target: "src/a.js", content: "export {}" }],
  });
  expect(await check()).toMatchObject({
    typecheck: { status: "incomplete", reason: expect.stringMatching(/Only TypeScript/) },
  });
}, 15000);
