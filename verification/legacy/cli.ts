// Only comparison tests need the old CLI. Resolving its path must not
// initialize the old SDK or pick up the package under development.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

const root = new URL("./node_modules/regpick/", import.meta.url);
const manifest = new URL("package.json", root);

export function referenceBin(): string {
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(metadata.name, "regpick");
  assert.equal(metadata.version, "0.99.1");
  return fileURLToPath(new URL(metadata.bin.regpick, root));
}

export async function prepareWriter() {
  if (!existsSync(manifest)) {
    await execa("npm", ["run", "test:reference"], {
      cwd: new URL("../../", import.meta.url),
      stdio: "inherit",
    });
  }
  return referenceBin();
}
