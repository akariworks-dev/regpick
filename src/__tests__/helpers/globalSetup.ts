import { existsSync } from "node:fs";
import { execa } from "execa";
import { executable } from "../../../verification/drivers.js";

export default async function setup() {
  if (!process.env.SKIP_BUILD) await execa("npm", ["run", "build"], { stdio: "inherit" });
  if (!existsSync("verification/legacy/node_modules/regpick/package.json")) {
    await execa("npm", ["run", "test:reference"], { stdio: "inherit" });
  }
  process.env.REGPICK_TEST_WRITER ??= await executable(
    "regpick",
    "test",
    "--bin",
    "regpick",
    "--no-run",
  );
}
