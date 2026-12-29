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
