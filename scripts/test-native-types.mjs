// Compare the installed preview with a real, independent TypeScript 7 compiler.
// Keep its tsc binary out of the development tree, which builds with TypeScript 6.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execa } from "execa";

export async function testNativeTypes(consumer) {
  const parent = path.join(consumer, "typescript 7");
  const cwd = path.join(parent, "app");
  const installed = path.join(consumer, "node_modules", "regpick");
  const bin = path.join(installed, "bin", "regpick.js");
  const { createRegpick } = await import(pathToFileURL(path.join(installed, "dist/config.mjs")));
  const { summarizeUpdate } = await import(pathToFileURL(path.join(installed, "dist/review.mjs")));
  const sdk = createRegpick({ cwd, offline: true });
  const put = (file, value) =>
    writeFile(path.join(cwd, file), typeof value === "string" ? value : JSON.stringify(value));
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(parent, "package.json"), '{"private":true}');
  await execa(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--include=optional",
      "--save-exact",
      "typescript@7.0.2",
    ],
    { cwd: parent },
  );
  const tsc = path.join(parent, "node_modules", "typescript", "bin", "tsc");
  assert.equal(
    (await execa(process.execPath, [tsc, "--version"], { cwd })).stdout,
    "Version 7.0.2",
  );

  const catalog = (size) => ({
    name: "button",
    files: [
      { path: "button.ts", target: "src/ui/button.ts", content: "export const size = " + size },
    ],
  });
  const request = { registry: "catalog.json", components: ["button"] };
  const add = ["add", request.registry, "button"];
  const cli = (...args) =>
    execa(process.execPath, [bin, ...args, "--offline", "--json"], { cwd, reject: false });
  async function snapshot() {
    const files = await readdir(cwd, { recursive: true, withFileTypes: true });
    const data = {};
    for (const f of files) {
      const file = path.join(f.parentPath, f.name);
      data[path.relative(cwd, file)] = f.isDirectory() ? null : await readFile(file, "utf8");
    }
    return data;
  }
  async function preview(code, ...args) {
    const before = await snapshot();
    const result = await cli(...args, "--typecheck", "--yes");
    assert.equal(result.exitCode, code, result.stderr || result.stdout);
    assert.equal(result.stderr, "");
    assert(!result.stdout.includes("private-literal"));
    const report = JSON.parse(result.stdout);
    const fromSDK =
      args[0] === "add"
        ? await sdk.plan({ ...request, typecheck: true })
        : await sdk.planUpdate({ typecheck: true });
    assert.deepEqual(report, fromSDK);
    assert.deepEqual(await snapshot(), before);
    return report;
  }

  await put("base.json", {
    compilerOptions: {
      module: "esnext",
      moduleResolution: "bundler",
      target: "es2022",
      lib: ["es5"],
      strict: true,
      types: [],
      noCheck: true,
      traceResolution: true,
      incremental: true,
    },
  });
  const config = '{\n  // app\n  "extends":"./base.json",\n  "include":["src"],\n}';
  await put("tsconfig.json", config);
  await put(request.registry, catalog(40));
  const ok = { status: "passed", checkedFiles: 1, diagnosticCount: 0, diagnostics: [] };
  assert.deepEqual((await preview(0, ...add)).typecheck, ok);
  await execa(process.execPath, [bin, ...add, "--yes", "--offline"], { cwd });
  assert.deepEqual((await preview(0, "update")).typecheck, { status: "no_changes" });

  await put(request.registry, catalog(44));
  const ordinary = await sdk.planUpdate();
  assert.match(ordinary.planId, /^[0-9a-f]{64}$/);
  const approved = await preview(0, "update");
  assert.deepEqual(approved.typecheck, ok);
  assert.equal(approved.planId, ordinary.planId);
  assert.equal(summarizeUpdate(approved).outcome, "ready");

  // Uncovered sources, invalid options and references must never approve.
  for (const unsupported of [
    { include: ["other.ts"] },
    { include: ["src"], compilerOptions: { noCheck: "yes" } },
    { include: ["src"], references: [{ path: "./other" }] },
  ]) {
    await put("other.ts", "export {};");
    await put("tsconfig.json", unsupported);
    const result = await preview(1, "update");
    assert.equal(result.typecheck.status, "incomplete");
    assert.equal(result.planId, undefined);
    assert.equal(summarizeUpdate(result).outcome, "not_checked");
  }
  await put("tsconfig.json", config);
  const file = "src/ui/button.ts";
  const invalid = 'export const x: number = "private-literal";';
  for (const [prefix, line, column] of [
    ["\uFEFF", 1, 14],
    ["\uFEFF\uFEFF", 1, 15],
    ["\uFEFF\uFEFF// Łódź 🖥️\r\n", 2, 14],
  ]) {
    const change = catalog(44);
    change.files[0].content = prefix + invalid;
    await put(request.registry, change);
    const result = await preview(1, "update");
    assert.equal(result.planId, undefined);
    assert.deepEqual(result.typecheck.diagnostics, [{ code: 2322, file, line, column }]);
  }
  // A syntax error stops tsc before the existing semantic error is reported.
  await put("src/app.ts", invalid);
  const broken = catalog(44);
  broken.files[0].content = "export const = 1;";
  await put(request.registry, broken);
  assert.deepEqual((await preview(1, "update")).typecheck.diagnostics, [
    { code: 1134, file, line: 1, column: 14 },
    { code: 1134, file, line: 1, column: 16 },
  ]);
  await put(request.registry, catalog(44));
  await put(
    "src/app.ts",
    'import { size } from "./ui/button";\r\n/* ż 🖥️ */ const x: 40 | "private-literal" = size;\n',
  );
  const failed = await preview(1, "update");
  assert.equal(failed.typecheck.status, "failed");
  assert.equal(failed.planId, undefined);
  assert.equal(summarizeUpdate(failed).outcome, "failed");
  assert.equal(failed.typecheck.diagnosticCount, 1);
  // Only this disposable comparison project ever receives the proposed bytes.
  await put("src/ui/button.ts", catalog(44).files[0].content);
  const result = await execa(
    process.execPath,
    [
      tsc,
      "--noEmit",
      "--noCheck",
      "false",
      "--traceResolution",
      "false",
      "--incremental",
      "false",
      "--pretty",
      "false",
    ],
    { cwd, reject: false },
  );
  assert.equal(result.exitCode, 1, result.stderr || result.stdout);
  const match = /^src[\\/]app.ts\((\d+),(\d+)\): error TS2322: /.exec(result.stdout);
  assert(match, result.stdout);
  assert.equal(result.stdout.match(/error TS/g).length, 1);
  assert.deepEqual(failed.typecheck.diagnostics, [
    { file: "src/app.ts", line: +match[1], column: +match[2], code: 2322 },
  ]);
  console.log("Verified native TypeScript 7.0.2 previews, plan IDs and diagnostics against tsc.");
}
