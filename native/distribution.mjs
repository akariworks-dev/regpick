// Build tooling only. Installed users never need Cargo, npm lifecycle
// scripts, a download server or a writable cache to run the engine.
import assert from "node:assert/strict";
import { copyFile, chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { currentTarget, targets, sha256 } from "../src/platform.ts";

export const target = currentTarget();
export const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

export function dependencies(version) {
  return Object.fromEntries(targets.map(({ name }) => [name, version]));
}

export function filename(name, version) {
  return name.replace(/^@/, "").replace("/", "-") + "-" + version + ".tgz";
}

export async function platformPackage(root, executable, { local = false } = {}) {
  const { name, os, cpu, libc, bin } = target;
  assert.equal((await execa(executable, ["--version"])).stdout, pkg.version);
  assert.deepEqual(pkg.optionalDependencies, dependencies(pkg.version));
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
  const manifest = {
    name,
    version: pkg.version,
    description: "Native Regpick engine for " + target.triple,
    license: pkg.license,
    repository: pkg.repository,
    os: [os],
    cpu: [cpu],
    ...(libc && { libc: [libc] }),
    regpickNative: pkg.regpickNative,
    sha256: sha256(destination),
    ...(local
      ? { private: true }
      : {
          publishConfig: { access: "public" },
          files: ["bin", "THIRD_PARTY_NOTICES.txt"],
        }),
  };
  await writeFile(join(root, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  return destination;
}

export function installLocal(root, executable) {
  return platformPackage(join(root, "node_modules", target.name), executable, { local: true });
}
