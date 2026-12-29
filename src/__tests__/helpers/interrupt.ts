import { execa } from "execa";
import { resolve } from "node:path";
import {
  driver,
  interruptAfter as nativeStop,
  testCommand,
} from "../../../verification/probes/cli.js";
import { interruptAfter as legacyStop } from "../../../verification/legacy/interrupt.js";

export { pauseCli } from "../../../verification/probes/cli.js";

type Stop = ReturnType<typeof nativeStop>;
export function interruptAfter(
  step: string,
  action: Stop["action"] | "exitAfterLink" = "exit",
  staged = false,
) {
  return action === "exitAfterLink" ? { legacyLink: step } : nativeStop(step, action, staged);
}

export function runInterrupted(
  stop: ReturnType<typeof interruptAfter>,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; reject?: false },
) {
  // Only 0.99.1 can leave its linked staging file at this exact boundary.
  if ("legacyLink" in stop) {
    const preload =
      "data:text/javascript;base64," +
      Buffer.from(legacyStop(stop.legacyLink, true)).toString("base64");
    const bin = resolve("verification/legacy/node_modules/regpick/bin/regpick.js");
    return execa(process.execPath, ["--import", preload, bin, ...args], {
      ...options,
      reject: false,
    });
  }
  const { file, env } = testCommand(args, stop);
  return execa(file, driver, { ...options, reject: false, env: { ...options.env, ...env } });
}
