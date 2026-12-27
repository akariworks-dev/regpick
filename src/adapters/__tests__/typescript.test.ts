import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { checkProjectTypes } from "../typescript.js";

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
