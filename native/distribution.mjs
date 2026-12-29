// Build tooling only. Installed users never need Cargo, npm lifecycle
// scripts, a download server or a writable cache to run the engine.
import assert from "node:assert/strict";
import { copyFile, chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { currentTarget, sha256 } from "../src/platform.ts";

import { publicPackage, platformManifest } from "./manifest.mjs";
export { dependencies, filename } from "./manifest.mjs";

export const target = currentTarget();
export const pkg = publicPackage();

export async function platformPackage(
  root,
  executable,
  { local = false, manifest: rootPackage = pkg } = {},
) {
  const { bin } = target;
  assert.equal((await execa(executable, ["--version"])).stdout, rootPackage.version);
  const destination = join(root, "bin", bin);
  await mkdir(join(root, "bin"), { recursive: true });
  for (const file of [root, join(root, "bin"), destination, join(root, "package.json")]) {
    const stat = await lstat(file).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    assert.ok(!stat?.isSymbolicLink(), "Refusing to overwrite a link at " + file);
  }
  await copyFile(executable, destination);
  await chmod(destination, 0o755);
  const manifest = platformManifest(rootPackage, target, sha256(destination));
  if (local) manifest.private = true;
  await writeFile(join(root, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  return destination;
}

export function installLocal(root, executable) {
  return platformPackage(join(root, "node_modules", target.name), executable, { local: true });
}
