import { existsSync } from "node:fs";
import { basename } from "node:path";
import { execa } from "execa";
import type { TestProject } from "vitest/node";
import { executable } from "../../../verification/drivers.js";

// Only these two suites interrupt the 0.99.1 writer between link and unlink.
// Prepare it once, before parallel workers start, never in the daily checks.
async function prepareReference(files: string[]) {
  const legacy = ["journal.e2e.test.ts", "remove.e2e.test.ts"];
  if (!files.some((file) => legacy.includes(basename(file)))) return;
  if (!existsSync("verification/legacy/node_modules/regpick/package.json")) {
    await execa("npm", ["run", "test:reference"], { stdio: "inherit" });
  }
}

export default async function setup(project: TestProject) {
  if (!process.env.SKIP_BUILD) await execa("npm", ["run", "build"], { stdio: "inherit" });
  await prepareReference(project.vitest.state.getPaths());
  project.onTestsRerun((files) => prepareReference(files.map((file) => file.moduleId)));
  process.env.REGPICK_TEST_WRITER ??= await executable(
    "regpick",
    "test",
    "--bin",
    "regpick",
    "--no-run",
  );
}
