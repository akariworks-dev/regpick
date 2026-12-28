#!/usr/bin/env node
// Older scripts invoke "node .../bin/regpick.js" directly. Package managers
// point regpick at the native executable and skip this compatibility shim.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const name = process.platform === "win32" ? "regpick.exe" : "regpick";
const result = spawnSync(join(import.meta.dirname, name), process.argv.slice(2), {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
