import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { execa } from "execa";

type Action =
  | "SIGINT"
  | "SIGTERM"
  | "storageFull"
  | "denyUnlock"
  | "denyPublication"
  | "directoryFull"
  | "exit"
  | "pause"
  | "replaceLock"
  | "editJournal"
  | "editLockfile"
  | { journal: string }
  | { base: string; edit: "missing" | "corrupt" };
export function interruptAfter(stop: string, action: Action = "exit", staged = false) {
  return { stop, action, staged };
}

export const driver = ["--exact", "atomic::failures::recovery_cli", "--nocapture"];

export function testCommand(args: string[], interrupt: ReturnType<typeof interruptAfter>) {
  const file = process.env.REGPICK_TEST_WRITER;
  assert(file, "Missing Rust test writer");
  return { file, env: { REGPICK_NATIVE_CRASH_TEST: JSON.stringify({ args, interrupt }) } };
}

// Use the normal CLI unless we need to intervene at a specific I/O boundary.
// Only the test target compiled by Cargo understands the handshake.
export function runCli(cwd: string, command: string[], stop?: ReturnType<typeof interruptAfter>) {
  const args = [...command, "--cwd", cwd];
  const options = { cwd, reject: false, timeout: 20_000 } as const;
  if (stop) {
    const { file, env } = testCommand(args, stop);
    return execa(file, driver, { ...options, env });
  }
  const file = process.env.REGPICK_NATIVE_BIN;
  assert(file, "Missing native CLI");
  return execa(file, args, options);
}

export function initProject(cwd: string, stop?: ReturnType<typeof interruptAfter>) {
  return runCli(cwd, ["init", "--force", "--yes"], stop);
}

export async function pauseCli<T>(
  cwd: string,
  command: string[],
  stop: string,
  during: () => Promise<T>,
  crash = false,
  staged = false,
  envOverrides: NodeJS.ProcessEnv = {},
) {
  const { file, env } = testCommand(
    [...command, "--cwd", cwd],
    interruptAfter(stop, "pause", staged),
  );
  const child = spawn(file, driver, {
    cwd,
    env: { ...process.env, ...envOverrides, ...env },
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const lines = createInterface({ input: child.stderr });
  let log = "";
  const reached = Promise.withResolvers<void>();
  lines.on("line", (line) => {
    if (line === "REGPICK_TEST_PAUSED") reached.resolve();
    else log += line + "\n";
  });
  child.stdout.resume();
  const closed = once(child, "close");
  try {
    await Promise.race([
      reached.promise,
      closed.then(() => {
        throw new Error("Writer exited before " + stop + "\n" + log);
      }),
    ]);
    const result = await during();
    child.stdin.end(crash ? "crash\n" : "finish\n");
    await closed;
    return { exitCode: child.exitCode, stderr: log, result };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    lines.close();
  }
}
