import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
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

// A direct pack can see files from an earlier build. Follow the emitted ESM
// and declaration imports, including lazy SDK and compiler modules, once.
async function checkBindings(dist, pkg) {
  const { default: ts } = await import("typescript");
  const files = new Set();
  for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), "Unexpected package link " + entry.name);
    const name = relative(dist, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (!/^licenses\/[^/]+\/(?:LICENSE|THIRD_PARTY_NOTICES)(?:\.md)?$/.test(name)) files.add(name);
  }
  // The launcher, extension host and TS 7 helper start by path.
  const used = new Set();
  for (const name of ["index", "nativeHost", "typecheck7"]) {
    used.add(name + ".mjs");
    const declaration = name + ".d.mts";
    if (files.has(declaration)) used.add(declaration);
  }
  for (const entry of Object.values(pkg.exports)) {
    if (typeof entry === "string") continue; // JSON
    for (const path of Object.values(entry)) used.add(path.replace(/^\.\/dist\//, ""));
  }
  for (const name of used) {
    assert.ok(files.delete(name), "Missing packaged module " + name);
    const source = await readFile(join(dist, name), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const path = posix.join(posix.dirname(name), fileName);
      used.add(name.endsWith(".d.mts") ? path.replace(/\.mjs$/, ".d.mts") : path);
    }
  }
  assert.equal(files.size, 0, "Unreferenced files in dist: " + [...files].join(", "));
}

export async function rootArchive(temp, root, pkg) {
  const npm = join(temp, "regpick");
  await mkdir(npm);
  for (const entry of [...pkg.files, "README.md", "LICENSE"]) {
    await cp(join(root, entry), join(npm, entry), { recursive: true });
  }
  await checkBindings(join(npm, "dist"), pkg);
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
