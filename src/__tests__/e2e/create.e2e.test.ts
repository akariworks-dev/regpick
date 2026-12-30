import { interruptAfter, runInterrupted } from "../helpers/interrupt.js";
import { useProject } from "../helpers/project.js";
import { execa } from "execa";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";

const bin = path.resolve("dist/index.mjs");
const workspace = useProject();
let cwd: string;
const run = (dir: string, ...args: string[]) =>
  execa(process.execPath, [bin, ...args], { cwd: dir, env: { CI: "true" } });
const create = (...args: string[]) => run(cwd, "create", ...args);
beforeEach(async () => {
  cwd = workspace.cwd;
});

it.each(["registry", "source", "transform", "resource"])(
  "creates a working %s project without installing dependencies",
  async (kind) => {
    const name = "team-" + kind;
    const dir = workspace.file(name);
    const args = kind === "registry" ? ["registry", name] : ["plugin", name, "--type", kind];
    const preview = await create(...args, "--dry-run", "--yes");
    expect(preview.stdout).toContain("package.json");
    expect(await workspace.files()).toEqual([]);
    await create(...args, "--yes");
    const files = await readdir(dir);
    expect(files).not.toContain("node_modules");
    expect(files).toContain("README.md");
    for (const file of files) expect(preview.stdout).toContain(file);
    const read = (file: string) => readFile(path.join(dir, file), "utf8");
    const pkg = JSON.parse(await read("package.json"));
    expect(pkg.private).toBe(true);
    const regpick = JSON.parse(await readFile("package.json", "utf8"));
    expect(pkg.devDependencies.regpick).toBe(regpick.version);
    expect(pkg.engines.node).toBe(regpick.engines.node);
    expect(await read("README.md")).toContain(regpick.engines.node);
    await run(dir, "validate", "demo", "--offline");
    const planned = await run(dir, "preview", "add", "demo", "label", "--diff", "--offline");
    expect(planned.stdout).toContain("label.ts");
    expect(await readdir(dir)).toEqual(files);
    await run(dir, "add", "demo", "label", "--yes", "--offline");
    const label = await read("src/label.ts");
    expect(label).toContain("value.trim()");
    if (kind === "transform") expect(label).toContain("// From team-transform");
    if (kind === "resource") {
      expect(JSON.parse(await read("tokens.json")).theme.radius).toBe(8);
      expect(await read("theme.css")).toContain("--radius: 8px;");
    }
    if (kind === "source")
      expect(await read("regpick.lock.json")).toContain("team-source://catalog");
  },
  20000,
);

it("does not evaluate the parent configuration or replace an existing directory", async () => {
  await writeFile(workspace.file("regpick.config.mjs"), 'throw new Error("untrusted")');
  await create("registry", "catalog", "--yes");
  const target = workspace.file("catalog", "label.ts");
  await writeFile(target, "local");
  await expect(create("registry", "catalog", "--yes")).rejects.toThrow(/already exists/);
  expect(await readFile(target, "utf8")).toBe("local");
});

it("requires explicit consent and complete arguments outside the terminal", async () => {
  await expect(create("registry", "catalog")).rejects.toThrow(/--yes/);
  await expect(create("plugin", "team", "--yes")).rejects.toThrow(/--type/);
  expect(await workspace.files()).toEqual([]);
});

it.each(["..", "../escape", "a/b", "a\\b", "con", "regpick", "x;bad", "white space"])(
  "refuses unsafe names %s",
  async (name) => {
    await expect(workspace.command("create", "registry", name, "--yes")).rejects.toThrow(
      /directory name/,
    );
    expect(await workspace.files()).toEqual([]);
  },
);

it("rejects symlinks to an existing project", async () => {
  const other = workspace.file("other");
  await mkdir(other);
  await symlink(other, workspace.file("alias"), "junction");
  await expect(create("registry", "alias", "--yes")).rejects.toThrow(/already exists/);
  expect(await readdir(other)).toEqual([]);
});

it("rejects a missing parent directory even for a preview", async () => {
  await expect(
    create("registry", "catalog", "--dry-run", "--cwd", workspace.file("missing")),
  ).rejects.toThrow(/existing parent directory/);
  expect(await workspace.files()).toEqual([]);
});

it.each(["storageFull", "denyPublication", "directoryFull"] as const)(
  "rolls back a starter when a file fails at %s",
  async (fault) => {
    const child = await runInterrupted(
      interruptAfter("regpick.config.json", fault),
      ["create", "registry", "fresh", "--yes"],
      { cwd },
    );
    expect(child.exitCode, child.stderr).toBe(1);
    expect(await workspace.files()).toEqual([]);
  },
);
