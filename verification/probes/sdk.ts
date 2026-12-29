// Exercise the Rust-backed public API during the package cutover.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
function load(module: string) {
  const root = process.env.REGPICK_TEST_SDK;
  assert(root, "Start the native model suite through verification/run.mjs");
  return import(pathToFileURL(join(root, module + ".mjs")).href);
}
export const { openProject, createRegpick }: typeof import("../../src/config.js") =
  await load("config");
export const { openWriter }: typeof import("../../src/write.js") = await load("write");
export const {
  evaluateReadiness,
  summarizeReadiness,
  evaluateRelease,
  summarizeProject,
  summarizeUpdate,
}: typeof import("../../src/review.js") = await load("review");
export type { ProjectReference, AddPlan } from "../../src/config.js";
