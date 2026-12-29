// The checkout is private. Unpublished native packages must not be fetched
// by npm ci. Only a staged distribution has exact platform dependencies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { targets } from "../src/platform.ts";

export function dependencies(version) {
  return Object.fromEntries(targets.map(({ name }) => [name, version]));
}

export function publicPackage() {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.private, true);
  assert.equal(pkg.optionalDependencies, undefined);
  for (const key of ["private", "scripts", "overrides", "devDependencies"]) delete pkg[key];
  return { ...pkg, optionalDependencies: dependencies(pkg.version) };
}

export function filename(name, version) {
  return name.replace(/^@/, "").replace("/", "-") + "-" + version + ".tgz";
}

export function platformManifest(pkg, target, sha256) {
  const { name, os, cpu, libc, triple } = target;
  return {
    name,
    version: pkg.version,
    description: "Native Regpick engine for " + triple,
    license: pkg.license,
    repository: pkg.repository,
    os: [os],
    cpu: [cpu],
    ...(libc && { libc: [libc] }),
    regpickNative: pkg.regpickNative,
    sha256,
    ...(pkg.private
      ? { private: true, gitHead: pkg.gitHead }
      : { publishConfig: { access: "public" } }),
    files: ["bin", "THIRD_PARTY_NOTICES.txt"],
  };
}
