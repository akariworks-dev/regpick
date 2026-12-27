import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { checkProjectTypes } from "../typescript.js";

it("reports the first failing tsc diagnostic stage and strips only the on-disk BOM", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "regpick types ")));
  try {
    await mkdir(join(cwd, "node_modules"));
    await symlink(
      resolve("node_modules/typescript"),
      join(cwd, "node_modules/typescript"),
      "junction",
    );
    const config = join(cwd, "tsconfig.json");
    const options = { types: [], lib: ["es5"], skipLibCheck: true };
    await writeFile(config, JSON.stringify({ compilerOptions: options }));
    const id = join(cwd, "unit.ts");
    const check = (content: string) =>
      checkProjectTypes(cwd, "tsconfig.json", [
        { id, before: { resolved: id, hash: null }, content },
      ]);
    expect(check('\uFEFFexport const x: number = "x";')).toMatchObject({
      status: "failed",
      diagnosticCount: 1,
      diagnostics: [{ code: 2322, file: "unit.ts", line: 1, column: 14 }],
    });
    await writeFile(join(cwd, "other.ts"), 'const bad: number = "x";');
    const syntax = check("export const = 1;");
    expect(syntax).toMatchObject({
      status: "failed",
      diagnosticCount: 2,
      diagnostics: [
        { code: 1134, file: "unit.ts" },
        { code: 1134, file: "unit.ts" },
      ],
    });
    await writeFile(
      config,
      JSON.stringify({ compilerOptions: { ...options, rootDir: "elsewhere" } }),
    );
    const invalid = check("export {};");
    expect(invalid.status).toBe("failed");
    if (invalid.status === "failed")
      expect(invalid.diagnostics.every((d) => d.code === 6059)).toBe(true);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}, 15000);

it("compares a physical destination with the physical project root", async () => {
  // Emulate a working path with a different spelling, like the short name
  // of the Windows runner's temporary directory.
  const root = await realpath(await mkdtemp(join(tmpdir(), "regpick types ")));
  try {
    const dir = join(root, "consumer");
    const cwd = join(root, "alias");
    await mkdir(join(dir, "node_modules"), { recursive: true });
    await symlink(dir, cwd, "junction");
    await symlink(
      resolve("node_modules/typescript"),
      join(dir, "node_modules/typescript"),
      "junction",
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { types: [], lib: ["es5"], skipLibCheck: true },
        include: ["src"],
      }),
    );
    const result = checkProjectTypes(cwd, "tsconfig.json", [
      {
        id: join(cwd, "src/card.ts"),
        before: { resolved: join(dir, "src/card.ts"), hash: null },
        content: "export const size: number = 42;",
      },
    ]);
    expect(result).toMatchObject({ status: "passed", checkedFiles: 1 });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
