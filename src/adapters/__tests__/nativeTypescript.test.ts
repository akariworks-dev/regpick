import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { locationAt, nativeFiles, nativeText, previewConfig } from "../nativeFiles.js";
import { inspectNativeTypes } from "../nativeProgram.js";
import { compilerText } from "../typescriptFiles.js";

let dir: string;
let config: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "regpick native ")));
  config = join(dir, "tsconfig.json");
  await writeFile(config, "{}");
  return () => rm(dir, { recursive: true, force: true });
});

it("uses the same single-BOM decoding as a UTF-8 read on disk", () => {
  expect(compilerText("\uFEFF\uFEFFcontent")).toBe("\uFEFFcontent");
  expect(compilerText("a\uFEFFb")).toBe("a\uFEFFb");
  expect(compilerText("")).toBe("");
});

it("preserves the UTF-16 span when the native SDK drops an extra BOM", () => {
  const text = "/* Łódź 🖥️ */ x\r\ny";
  const plain = { text, end: text.length };
  expect(nativeText(plain)).toBe(text);
  const decoded = nativeText({ text, end: text.length + 1 });
  expect(decoded).toBe("\uFEFF" + text);
  expect(locationAt(decoded, decoded.indexOf("x"))).toEqual({
    line: 1,
    column: text.indexOf("x") + 2,
  });
  expect(locationAt(decoded, decoded.indexOf("y"))).toEqual({ line: 2, column: 1 });
  expect(locationAt(decoded, -1)).toBeUndefined();
  expect(locationAt(decoded, decoded.length + 1)).toBeUndefined();
  expect(() => nativeText({ text, end: text.length + 2 })).toThrow();
});

it("checks the physical configuration again in the helper before reading it", async () => {
  const child = join(dir, "app");
  await mkdir(child);
  await symlink(dir, join(child, "outside"), "junction");
  expect(previewConfig(join(child, "outside", "tsconfig.json"), child).reason).toMatch(/inside/);
});

it.each(["no read", "stale source", "missing BOM"])(
  "withholds a clean result for a native snapshot with %s",
  async (scenario) => {
    const id = join(dir, "unit.ts");
    const compiler = join(dir, "compiler.cjs");
    const wanted = "export const x = 1;";
    const content = scenario === "missing BOM" ? "\uFEFF\uFEFF" + wanted : wanted;
    await writeFile(id, "export const x = 0;");
    await writeFile(
      compiler,
      `exports.API = class {
        constructor({fs}) { this.fs = fs }
        updateSnapshot({openProjects: [config]}) {
          const { compilerOptions } = JSON.parse(this.fs.readFile(config));
          const name = ${JSON.stringify(id)};
          if (${scenario !== "no read"}) this.fs.readFile(name);
          const text = ${JSON.stringify(scenario === "stale source" ? "export const x = 0;" : wanted)};
          const program = {
            getConfigFileParsingDiagnostics() { return [] },
            getSourceFileNames() { return [name] },
            getSourceFile() { return {text, end: text.length} },
            getSyntacticDiagnostics() { return [] },
            getProgramDiagnostics() { return [] },
            getGlobalDiagnostics() { return [] },
            getSemanticDiagnostics() { return [] }
          };
          const project = { compilerOptions, program };
          return { getProject: () => project, getProjects: () => [project] };
        }
        close() {}
      }`,
    );
    const report = await inspectNativeTypes({
      compiler,
      cwd: dir,
      config,
      sources: [{ id, before: { resolved: id, hash: "test" }, content }],
    });
    expect(report).toEqual({
      status: "incomplete",
      reason: "The compiler could not read the proposed TypeScript content.",
    });
  },
);

it("overrides checking options in memory and maps JSONC positions back to disk", async () => {
  const lines = [
    "{",
    '  "compilerOptions": {',
    '    "noCheck": true, "traceResolution": true, "noEmit": false,',
    '    /* ż 🖥️ */ "moduleResolution": "bundler",',
    "  },",
    '  "include": ["src"],',
    "}",
  ];
  const original = "\uFEFF" + lines.join("\r\n");
  await writeFile(config, original);
  const updated = previewConfig(config);
  if (!updated.text) throw Error(updated.reason);
  expect(updated.text).toContain('"noCheck": false');
  expect(updated.text).toContain('"traceResolution": false');
  expect(updated.text).toContain('"noEmit": true');
  expect(updated.location(updated.text.indexOf('"bundler"'))).toEqual({
    line: 4,
    column: lines[3].indexOf('"bundler"') + 1,
  });
  expect(updated.location(updated.text.indexOf('"include"'))).toEqual({ line: 6, column: 3 });
  expect(updated.location(updated.text.indexOf("false"))).toBeUndefined();
  expect(await readFile(config, "utf8")).toBe(original);
});

it("overrides inherited flags even when the child config has no compilerOptions", async () => {
  await writeFile(config, '{"extends":"./shared.json","include":["src"]}');
  const updated = previewConfig(config);
  if (!updated.text) throw Error(updated.reason);
  expect(JSON.parse(updated.text)).toEqual({
    extends: "./shared.json",
    include: ["src"],
    compilerOptions: { noEmit: true, noCheck: false, traceResolution: false },
  });
  expect(updated.location(updated.text.indexOf('"noCheck"'))).toBeUndefined();
});

it.each([
  "{",
  "[]",
  '{"references":[{"path":"../other"}]}',
  '{"references":false}',
  '{"compilerOptions":null}',
  '{"compilerOptions":{"noCheck":"true"}}',
  '{"compilerOptions":{"traceResolution":1}}',
  '{"compilerOptions":{"noEmit":{}}}',
  '{"compilerOptions":{"noCheck":false,"no\\u0043heck":true}}',
  '{"compilerOptions":{},"compilerOptions":{}}',
  '{"compilerOptions":{"__proto__":{}}}',
])("rejects ambiguous or unsupported compiler inputs (%#)", async (raw) => {
  await writeFile(config, raw);
  expect(previewConfig(config).reason).toMatch(/configuration/);
  expect(await readFile(config, "utf8")).toBe(raw);
});

it("merges virtual directories with real entries and exposes the same bytes via links", async () => {
  const src = join(dir, "src");
  const link = join(dir, "linked");
  const actual = join(src, "ui", "button.ts");
  const id = join(link, "ui", "button.ts");
  await mkdir(src);
  await mkdir(join(src, "icons"));
  await writeFile(join(src, "existing.ts"), "x");
  await symlink(src, link, "junction");
  const proposal = { id, before: { resolved: actual, hash: null }, content: "\uFEFFexport {};" };
  const host = nativeFiles(dir, config, "virtual", [proposal]);
  expect(host.fs.getAccessibleEntries(link)?.files).toEqual(["existing.ts"]);
  expect(host.fs.getAccessibleEntries(src)?.directories.toSorted()).toEqual(["icons", "ui"]);
  expect(host.fs.getAccessibleEntries(join(link, "ui"))).toEqual({
    files: ["button.ts"],
    directories: [],
  });
  expect(host.fs.fileExists(actual)).toBe(true);
  expect(host.fs.directoryExists(join(link, "ui"))).toBe(true);
  expect(host.served.size).toBe(0);
  expect(host.fs.readFile(id)).toBe("export {};");
  expect(host.fs.readFile(actual)).toBe("export {};");
  expect(host.fs.readFile(config)).toBe("virtual");
  expect(host.fs.readFile(join(src, "existing.ts"))).toBeUndefined();
  expect(host.served).toEqual(new Set([config, actual]));
  expect(host.failed()).toBe(false);
  expect((await readdir(src)).sort()).toEqual(["existing.ts", "icons"]);
  expect(() =>
    nativeFiles(dir, config, "virtual", [proposal, { ...proposal, id: actual }]),
  ).toThrow();
  expect(() =>
    nativeFiles(dir, config, "virtual", [{ ...proposal, id: join(src, "moved.ts") }]),
  ).toThrow();
});
