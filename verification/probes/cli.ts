import { fileURLToPath } from "node:url";
import { execa } from "execa";

// Use the checked-out sources even when dist/ has not been built. The
// optional filesystem hook applies to the child only.
export function runCli(cwd: string, command: string[], preload?: string) {
  const args = ["--import", "tsx"];
  if (preload) {
    const hook = Buffer.from(preload).toString("base64");
    args.push("--import", "data:text/javascript;base64," + hook);
  }
  const cli = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
  return execa(process.execPath, [...args, cli, ...command, "--cwd", cwd], {
    reject: false,
    timeout: 20_000,
  });
}

export function initProject(cwd: string, preload?: string) {
  return runCli(cwd, ["init", "--force", "--yes"], preload);
}
