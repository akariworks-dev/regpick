import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import path from "node:path";
import { describe, expect, it } from "vitest";

const project = useProject();

describe("argument validation before side effects", () => {
  const cli = path.resolve("bin/regpick.js");
  const { cli: run, files, read, write } = project;

  it("rejects older Node releases before initializing a project", async () => {
    const result = await execa(
      "node",
      [
        "--input-type=module",
        "-e",
        `Object.defineProperty(process.versions, "node", { value: "22.12.0" });
       await import("node:url").then(({pathToFileURL}) => import(pathToFileURL(process.argv[1])));`,
        cli,
        "init",
        "--yes",
      ],
      { cwd: project.cwd, reject: false },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Regpick requires Node.js >=22.13.0. Detected 22.12.0.");
    expect(await files()).toEqual([]);
  });

  it("never treats --force=false as permission to overwrite the config", async () => {
    const file = "regpick.config.json";
    const content = '{"registry":{"sources":{"ui":"./ui.json"}}}';
    await write(file, content);
    await expect(run("init", "--yes", "--force=false")).rejects.toThrow(/ValidationError.*--force/);
    expect(await read(file)).toBe(content);
  });

  it("rejects a bad command before loading config or processing a pending journal", async () => {
    await write("regpick.config.mjs", 'throw new Error("config loaded")');
    const journal = ".regpick-journal.json";
    await write(journal, "pending");
    await expect(run("ad")).rejects.toThrow(/Unknown command/);
    expect(await files()).toEqual([".regpick-journal.json", "regpick.config.mjs"]);
    expect(await read(journal)).toBe("pending");
  });

  it("does not commit a partial selection", async () => {
    const manifest = path.resolve("examples/simple-utils-registry/registry.json");
    await expect(run("add", manifest, "--select=format-date,typo", "-y")).rejects.toThrow(
      /Unknown components: typo/,
    );
    expect(await files()).toEqual([]);
  });

  it("runs a real demo without loading or modifying the caller project", async () => {
    await write("regpick.config.mjs", 'throw new Error("config loaded")');
    const before = await files();
    const { cwd } = project;
    const { stdout } = await execa(process.execPath, [cli, "demo"], {
      cwd,
      env: { TMPDIR: cwd, TMP: cwd, TEMP: cwd, REGPICK_CACHE_DIR: cwd },
    });
    expect(stdout).toContain("Merged src/greeting.ts");
    expect(stdout).toContain("overlapping edits");
    expect(stdout).toContain("keep_modified");
    expect(stdout).toContain("Demo cleaned up");
    expect(await files()).toEqual(before);
  });

  it("keeps piped help and demo help free of side effects", async () => {
    expect((await run()).stdout).toContain("regpick demo");
    expect((await run("demo", "--help")).stdout).toContain("demo");
    expect(await files()).toEqual([]);
  });
});
