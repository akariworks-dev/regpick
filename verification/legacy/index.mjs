// Isolate the last JS engine from both the package and the checkout's
// node_modules/.bin. Tests must never resolve the package under development.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const root = new URL("./node_modules/regpick/", import.meta.url);
const metadata = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
assert.equal(metadata.name, "regpick");
assert.equal(metadata.version, "0.99.1");
export const bin = fileURLToPath(new URL(metadata.bin.regpick, root));
export * as sdk from "regpick";
export * as review from "regpick/review";
export { parseRegpickResult } from "regpick/result";
export { openWriter } from "regpick/write";
