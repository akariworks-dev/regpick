// Local release preparation only. Cargo owns its lock file.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { execa } from "execa";
import { valid } from "semver";

const { version, private: local } = JSON.parse(await readFile("package.json", "utf8"));
assert.ok(local && valid(version) === version);
const file = "Cargo.toml";
const cargo = await readFile(file, "utf8");
const pattern = /(\[workspace\.package\]\r?\nversion = )"[^"]+"/;
assert.match(cargo, pattern);
const next = cargo.replace(pattern, '$1"' + version + '"');
if (next !== cargo) await writeFile(file, next);
await execa("cargo", ["check", "--workspace"], { stdio: "inherit" });
