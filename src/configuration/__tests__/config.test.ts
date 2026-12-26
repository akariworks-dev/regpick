import { useProject } from "@/__tests__/helpers/project.js";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import fs from "node:fs/promises";
import path from "node:path";

import { NodeFileSystemLive } from "@/adapters/fs/node.js";
import { DEFAULT_CONFIG } from "@/domain/configModel.js";
import { generateConfigCode } from "../generator.js";
import { readConfig } from "../loader.js";
import { writeConfiguration } from "@/application/configuration.js";
import { prepareInit } from "../init.js";
import { ProjectLive } from "@/adapters/projectLayer.js";
import { withWriteSession, rejectPending } from "@/transactions/session.js";

const prepare = (cwd: string) =>
  Effect.runPromise(prepareInit(cwd).pipe(Effect.provide(NodeFileSystemLive)));

const publish = (plan: Awaited<ReturnType<typeof prepare>>) =>
  Effect.runPromise(
    withWriteSession(plan.cwd, rejectPending, writeConfiguration(plan)).pipe(
      Effect.provide(ProjectLive),
    ),
  );

const project = useProject();
const { read, write } = project;
let cwd: string;
beforeEach(() => {
  cwd = project.cwd;
});

describe("config discovery and initialization", () => {
  it("uses built-in defaults until a project supplies settings", async () => {
    expect(await Effect.runPromise(readConfig(cwd))).toEqual({
      config: DEFAULT_CONFIG,
      configPath: null,
    });
  });

  it.each(["mjs", "ts", "cjs"])(
    "round-trips an initialized %s config without a local package",
    async (extension) => {
      if (extension === "ts") await write("tsconfig.json", "{}");
      if (extension === "cjs") await write("package.json", '{"type":"commonjs"}');
      const written = await prepare(cwd);
      expect(written.exists).toBe(false);
      await publish(written);
      expect(written.filePath).toBe(project.file("regpick.config." + extension));
      const loaded = await Effect.runPromise(readConfig(cwd));
      expect(loaded).toEqual({ config: DEFAULT_CONFIG, configPath: written.filePath });
      const second = await prepare(cwd);
      expect(second).toMatchObject({ filePath: written.filePath, exists: true });
    },
  );

  it.each(["regpick.json", ".regpickrc", "regpickrc.cjs", ".regpickrc.ts", "regpick.config"])(
    "blocks retired %s before running child modules or preparing init",
    async (name) => {
      const file = project.file(name);
      const raw = 'throw new Error("executed")';
      await fs.writeFile(file, raw);
      const child = project.file("child");
      await fs.mkdir(child);
      await fs.writeFile(path.join(child, "regpick.config.mjs"), raw);
      await expect(Effect.runPromise(readConfig(child))).rejects.toThrow(
        /Unsupported config.*regpick.config/,
      );
      await expect(prepare(cwd)).rejects.toThrow(/Unsupported config/);
      expect(await fs.readFile(file, "utf8")).toBe(raw);
    },
  );

  it("rejects ambiguous local modules before evaluating them", async () => {
    await write("regpick.config.mjs", 'throw new Error("executed")');
    await write("regpick.config.json", "{}");
    await expect(Effect.runPromise(readConfig(cwd))).rejects.toThrow(/Multiple local/);
    await expect(prepare(cwd)).rejects.toThrow(/Multiple local/);
  });

  it("protects edits made after init prepared a replacement", async () => {
    const file = project.file("regpick.config.json");
    await fs.writeFile(file, "{}");
    const plan = await prepare(cwd);
    await fs.writeFile(file, "changed");
    await expect(publish(plan)).rejects.toThrow(/inputs changed while planning/);
    expect(await fs.readFile(file, "utf8")).toBe("changed");
  });

  it("merges regpick.config.json with package.json and built-in mappings", async () => {
    const file = project.file("regpick.config.json");
    await write("regpick.config.json", {
      registry: { sources: { ui: "./ui" } },
      resolve: { targets: { icon: "./icons" } },
      install: { overwritePolicy: "overwrite" },
    });
    await write("package.json", {
      regpick: { registry: { sources: { ui: "./fallback", remote: "https://example.com" } } },
    });
    const { config, configPath } = await Effect.runPromise(readConfig(cwd));
    expect(configPath).toBe(file);
    expect(config.install.overwritePolicy).toBe("overwrite");
    expect(config.registry.sources).toEqual({ ui: "./ui", remote: "https://example.com" });
    expect(config.resolve.targets).toEqual({ ...DEFAULT_CONFIG.resolve.targets, icon: "./icons" });
  });

  it("inherits parent settings but never overwrites the parent on init", async () => {
    const text = '{"install":{"overwritePolicy":"skip"}}';
    await write("regpick.config.json", text);
    const child = project.file("a", "b", "c");
    await fs.mkdir(child, { recursive: true });
    await fs.writeFile(
      path.join(child, "package.json"),
      '{"regpick":{"install":{"overwritePolicy":"overwrite"}}}',
    );
    const inherited = await Effect.runPromise(readConfig(child));
    expect(inherited.configPath).toBe(project.file("regpick.config.json"));
    expect(inherited.config.install.overwritePolicy).toBe("skip");
    const result = await prepare(child);
    await publish(result);
    expect(path.dirname(result.filePath)).toBe(child);
    expect(await read("regpick.config.json")).toBe(text);
  });

  it.each([{ install: { overwritePolicy: null } }, { registries: {} }])(
    "reports invalid source fields before merging defaults",
    async (input) => {
      const file = project.file("regpick.config.json");
      await fs.writeFile(file, JSON.stringify(input));
      const result = await Effect.runPromise(Effect.result(readConfig(cwd)));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConfigError", message: expect.stringContaining(file) },
      });
    },
  );

  it("escapes quotes and slashes in generated JavaScript", async () => {
    const aliases = { 'some"prefix': "C:\\icons\\new" };
    const custom = { ...DEFAULT_CONFIG, resolve: { ...DEFAULT_CONFIG.resolve, aliases } };
    await write("regpick.config.mjs", generateConfigCode(custom, "mjs"));
    expect((await Effect.runPromise(readConfig(cwd))).config.resolve.aliases).toEqual(aliases);
  });

  it("does not replace a new file created after discovery", async () => {
    const target = await prepare(cwd);
    await fs.writeFile(target.filePath, "created elsewhere");
    await expect(publish(target)).rejects.toThrow(/changed during review/);
    expect(await fs.readFile(target.filePath, "utf8")).toBe("created elsewhere");
  });

  it("refuses to overwrite either file if a second config appears", async () => {
    const original = project.file("regpick.config.json");
    await fs.writeFile(original, "broken");
    const target = await prepare(cwd);
    const other = project.file("regpick.config.mjs");
    await fs.writeFile(other, "created elsewhere");
    await expect(publish(target)).rejects.toThrow(/Multiple local/);
    expect(await fs.readFile(original, "utf8")).toBe("broken");
    expect(await fs.readFile(other, "utf8")).toBe("created elsewhere");
  });
});

describe("configuration evidence before merging", () => {
  it.each([
    ["regpick.config.json", '{"install":{"overwritePolicy":"skip","overwritePolicy":"overwrite"}}'],
    ["regpick.config.json", String.raw`{"registry":{"sources":{"ui":"one","u\u0069":"two"}}}`],
    ["regpick.config.json", '{"plugins":[],"plugins":[]}'],
    ["package.json", '{"regpick":{},"regpick":{}}'],
    [
      "package.json",
      String.raw`{"regpick":{"install":{"packageManager":"npm","package\u004danager":"pnpm"}}}`,
    ],
    [
      "regpick.config.json",
      Buffer.concat([
        Buffer.from('{"registry":{"sources":{"ui":"'),
        Buffer.from([255]),
        Buffer.from('"}}}'),
      ]),
    ],
  ] as const)("rejects ambiguous or invalid JSON from %s", async (name, raw) => {
    const file = project.file(name);
    await fs.writeFile(file, raw);
    const child = project.file("child");
    await fs.mkdir(child);
    await fs.writeFile(
      path.join(child, "regpick.config.json"),
      '{"install":{"overwritePolicy":"prompt"}}',
    );
    const result = await Effect.runPromise(Effect.result(readConfig(child)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ConfigError", message: expect.stringContaining("unique keys") },
    });
    expect(await fs.readFile(file)).toEqual(Buffer.from(raw));
  });

  it("limits the package key check to Regpick settings", async () => {
    await fs.writeFile(
      project.file("package.json"),
      '{"other":{"key":1,"key":2},"regpick":{"install":{"overwritePolicy":"skip"}}}',
    );
    expect((await Effect.runPromise(readConfig(cwd))).config.install.overwritePolicy).toBe("skip");
  });
});
