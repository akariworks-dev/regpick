import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { interruptAfter } from "../../src/__tests__/helpers/interrupt.js";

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

// Pause after the actual I/O completes. The parent performs its edit or
// competing write before allowing the child to proceed or crash.
export async function pauseCli<T>(
  cwd: string,
  command: string[],
  stop: string,
  during: () => Promise<T>,
  crash = false,
) {
  const preload = Buffer.from(interruptAfter(stop, "pause")).toString("base64");
  const child = fork(new URL("../../src/index.ts", import.meta.url), [...command, "--cwd", cwd], {
    execArgv: ["--import", "tsx", "--import", "data:text/javascript;base64," + preload],
    silent: true,
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  let log = "";
  child.stderr?.on("data", (chunk) => {
    log += chunk;
  });
  child.stdout?.resume();
  const closed = once(child, "close");
  try {
    const [point] = await Promise.race([once(child, "message"), closed]);
    assert.equal(point, stop, log);
    const result = await during();
    child.send(crash ? "crash" : "finish");
    await closed;
    return { exitCode: child.exitCode, stderr: log, result };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}
