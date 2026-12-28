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
        `Object.defineProperty(process.versions, "node", { value: "22.24.0" });
       await import("node:url").then(({pathToFileURL}) => import(pathToFileURL(process.argv[1])));`,
        cli,
        "init",
        "--yes",
      ],
      { cwd: project.cwd, reject: false },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Regpick requires Node.js >=24.0.0. Detected 22.24.0.");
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

  it("reviews an existing button offline without loading or modifying the caller project", async () => {
    await write("regpick.config.mjs", 'throw new Error("config loaded")');
    await write("package.json", "not a package manifest");
    await write("components.json", "not a registry");
    await write(".regpick-journal.json", "pending");
    const before = await files();
    const { cwd } = project;
    const { stdout } = await execa(process.execPath, [cli, "demo"], {
      cwd,
      env: { TMPDIR: cwd, TMP: cwd, TEMP: cwd, REGPICK_CACHE_DIR: "invalid-relative-path" },
    });
    expect(stdout).toContain("regpick track @demo/button --portable --offline --yes");
    expect(stdout).toMatch(/working_tree +src\/components\/ui\/button.tsx/);
    const plan = stdout.match(/Plan ID ([a-f0-9]{64})/)?.[1];
    expect(plan).toBeDefined();
    expect(stdout.match(/Plan ID /g)).toHaveLength(1);
    expect(stdout).toContain("regpick update button --merge --offline --expect-plan " + plan);
    expect(stdout).toMatch(/Local +changed line 4\n +Registry +changed line 6\n +Proposed merge/);
    expect(stdout).toContain('className="px-5 py-2"');
    expect(stdout).toMatch(/- +style={{ minHeight: 40 }}\n\+ +style={{ minHeight: 44 }}/);
    expect(stdout).toContain("Merged src/components/ui/button.tsx");
    expect(stdout).toMatch(/modified +src\/components\/ui\/button.tsx[\s\S]+No updates found/);
    expect(stdout).toContain("The registry check reports up_to_date in JSON.");
    expect(stdout).toContain("overlapping edits");
    expect(stdout).toMatch(
      /Local +changed line 4\n +Registry +changed line 4, changed line 6\n +Comparison only/,
    );
    expect(stdout).toMatch(/Overlap +local line 4 \| registry line 4/);
    expect(stdout).toMatch(/Also review +registry line 6/);
    expect(stdout).toContain("Keeping your file now would skip the height change on line 6.");
    expect(stdout).toMatch(/- +className="px-5 py-2"\n\+ +className="px-4 py-2"/);
    expect(stdout).toMatch(/- +style={{ minHeight: 44 }}\n\+ +style={{ minHeight: 48 }}/);
    expect(stdout).toContain("Update blocked by 1 file conflict.");
    expect(stdout).toContain(
      "keep the local file, accept the registry file, skip the component or cancel",
    );
    expect(stdout.match(/--expect-plan/g)).toHaveLength(1);
    expect(stdout).toContain("keep_modified");
    expect(stdout).toContain("Demo cleaned up");
    expect(await files()).toEqual(before);
    expect(await read(".regpick-journal.json")).toBe("pending");
    expect(await read("package.json")).toBe("not a package manifest");
    expect(await read("components.json")).toBe("not a registry");
  });

  it("cleans up the demo when the process exits after tracking the file", async () => {
    const { cwd } = project;
    await write("regpick.lock.json", "untouched");
    await write(
      "exit.mjs",
      [
        'import fs from "node:fs/promises";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const rename = fs.rename;",
        "fs.rename = async (from, to) => {",
        "  await rename(from, to);",
        '  if (to.endsWith("regpick.lock.json")) process.exit(83);',
        "};",
        "syncBuiltinESMExports();",
      ].join("\n"),
    );
    const stopped = await execa(process.execPath, ["--import", "./exit.mjs", cli, "demo"], {
      cwd,
      env: { TMPDIR: cwd, TMP: cwd, TEMP: cwd },
      reject: false,
    });
    expect(stopped.exitCode, stopped.stderr).toBe(83);
    expect(await files()).toEqual(["exit.mjs", "regpick.lock.json"]);
    expect(await read("regpick.lock.json")).toBe("untouched");
  });

  it("keeps piped help and demo help free of side effects", async () => {
    expect((await run()).stdout).toContain("regpick demo");
    expect((await run("demo", "--help")).stdout).toContain("demo");
    expect(await files()).toEqual([]);
  });
});
