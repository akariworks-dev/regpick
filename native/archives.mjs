import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { filename } from "./manifest.mjs";

export async function save(file, content) {
  try {
    await writeFile(file, content, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST" || !content.equals(await readFile(file))) throw error;
  }
}

export async function archive(temp, cwd, name, version, program, required) {
  // npm records POSIX permission bits in the tarball. Avoid propagating a
  // builder's umask into consumer files, including dependency notices.
  for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), "Unexpected package link " + entry.name);
    const file = join(entry.parentPath, entry.name);
    if (process.platform !== "win32")
      await chmod(file, file === join(cwd, program) ? 0o755 : 0o644);
  }
  const { stdout } = await execa(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
    { cwd },
  );
  const [packed] = JSON.parse(stdout);
  assert.equal(packed.filename, filename(name, version));
  for (const file of required) {
    assert.ok(
      packed.files.some((f) => f.path === file),
      "Missing " + file,
    );
  }
  assert.ok(!packed.files.some((f) => f.path.includes("node_modules/")));
  const bytes = await readFile(join(temp, packed.filename));
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { name: packed.filename, bytes, digest };
}

export async function rootArchive(temp, root, pkg) {
  const npm = join(temp, "regpick");
  await mkdir(npm);
  for (const entry of [...pkg.files, "README.md", "LICENSE"]) {
    await cp(join(root, entry), join(npm, entry), { recursive: true });
  }
  await writeFile(join(npm, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  return archive(temp, npm, pkg.name, pkg.version, pkg.bin.regpick, [
    "LICENSE",
    "README.md",
    "bin/regpick.js",
    "dist/index.mjs",
    "dist/config.mjs",
    "dist/write.mjs",
    "dist/nativeHost.mjs",
  ]);
}
