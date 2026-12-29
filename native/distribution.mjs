// Build tooling only. Installed users never need Cargo, npm lifecycle
// scripts, a download server or a writable cache to run the engine.
import assert from "node:assert/strict";
import { copyFile, chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { inc } from "semver";
import { currentTarget, sha256 } from "../src/platform.ts";

import { publicPackage, platformManifest } from "./manifest.mjs";
export { dependencies, filename } from "./manifest.mjs";

export const target = currentTarget();
export const pkg = publicPackage();

// Private snapshots have only one native companion. Advertising unpublished
// builds for the other hosts leaves some npm lockfiles unusable by npm ci.
export function previewPackage(commit) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  const host = target.os + "-" + target.cpu;
  const version = inc(pkg.version, "minor") + "-preview." + host + ".g" + commit.slice(0, 12);
  return {
    ...pkg,
    version,
    optionalDependencies: { [target.name]: version },
    gitHead: commit,
    private: true,
  };
}

// Create one directory at a time. Recursive mkdir could populate an
// unrelated directory through an existing link before we inspect it.
async function directory(path) {
  try {
    await mkdir(path);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    assert.ok((await lstat(path)).isDirectory(), "Refusing to stage through " + path);
  }
}

async function replaceable(path) {
  const stat = await lstat(path).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  assert.ok(!stat || (stat.isFile() && stat.nlink === 1), "Refusing to overwrite " + path);
}

export async function platformPackage(
  root,
  executable,
  { local = false, manifest: rootPackage = pkg } = {},
) {
  const { bin } = target;
  const destination = join(root, "bin", bin);
  const metadata = join(root, "package.json");
  await directory(root);
  await directory(dirname(destination));
  await replaceable(destination);
  await replaceable(metadata);

  // Never truncate an existing inode. A reader between renames detects
  // a digest mismatch and refuses to launch a partially updated package.
  const temp = await mkdtemp(join(root, ".stage-"));
  try {
    const staged = join(temp, bin);
    const description = join(temp, "package.json");
    await copyFile(executable, staged);
    await chmod(staged, 0o755);
    const manifest = platformManifest(rootPackage, target, sha256(staged, target));
    assert.equal((await execa(staged, ["--version"])).stdout, rootPackage.version);
    if (local) manifest.private = true;
    await writeFile(description, JSON.stringify(manifest, null, 2) + "\n");
    await rename(staged, destination);
    await rename(description, metadata);
    return destination;
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function installLocal(root, executable) {
  const modules = join(root, "node_modules");
  const dependency = join(modules, target.name);
  await directory(modules);
  await directory(dirname(dependency));
  return platformPackage(dependency, executable, { local: true });
}
