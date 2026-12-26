import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { interruptAfter } from "../../src/__tests__/helpers/interrupt.js";

// Use the checked-out sources even when dist/ has not been built. The
// optional filesystem hook applies to the child only and exits with 86.
export function initProject(cwd: string, stopAfter?: string) {
  const args = ["--import", "tsx"];
  if (stopAfter) {
    const hook = Buffer.from(interruptAfter(stopAfter)).toString("base64");
    args.push("--import", "data:text/javascript;base64," + hook);
  }
  const cli = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
  return execa(process.execPath, [...args, cli, "init", "--cwd", cwd, "--force", "--yes"], {
    reject: false,
    timeout: 20_000,
  });
}
