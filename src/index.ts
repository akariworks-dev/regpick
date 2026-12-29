import { spawn } from "node:child_process";
import { constants } from "node:os";
import { engine } from "./platform.js";

// Preserve the terminal and exit contract. In particular a JS parent must
// stay alive while a cancelled writer finishes a pending transaction.
async function launch(argv: string[]) {
  const { file, args } = engine();
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(file, [...args, ...argv], { stdio: "inherit", windowsHide: true });
    const forward = (signal: NodeJS.Signals) => {
      // A Windows console sends Ctrl+C to both processes. child.kill
      // would call TerminateProcess and bypass the writer's cleanup.
      if (process.platform === "win32" && signal === "SIGINT") return;
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, forward);
    child.once("error", () =>
      reject(
        new Error("Cannot start the Regpick engine. Check the installation and system libraries."),
      ),
    );
    child.once("close", (code, signal) => {
      for (const signal of signals) process.off(signal, forward);
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

const argv = process.argv.slice(2);

function fail(code: "ValidationError" | "RuntimeError", message: string) {
  if (argv.slice(0, argv.indexOf("--") < 0 ? argv.length : argv.indexOf("--")).includes("--json")) {
    console.log(JSON.stringify({ schemaVersion: 1, status: "error", error: { code, message } }));
  } else console.error(message);
  process.exitCode = 1;
}

// Node decodes argv before this module runs. A replacement character
// cannot be distinguished from malformed input by the launcher.
if (argv.some((arg) => !arg.isWellFormed() || arg.includes("\ufffd"))) {
  fail("ValidationError", "Expected UTF-8 arguments. Use the native CLI for a literal U+FFFD.");
} else {
  try {
    process.exitCode = await launch(argv);
  } catch (error) {
    fail(
      "RuntimeError",
      error instanceof Error ? error.message : "Cannot start the Regpick engine.",
    );
  }
}
