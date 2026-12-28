// Loaded only from the temporary dist/ created by upstream.mjs. Select
// the writer once, before running the operation. Never retry a failure.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const preload = process.execArgv.some((arg) => /^--(?:import|require)(?:=|$)/.test(arg));
const interrupt = globalThis[Symbol.for("regpick.test.interrupt")];
const args = process.argv.slice(2);
const trace = (kind) => appendFileSync(process.env.REGPICK_TEST_TRACE, kind + "\n");

if (interrupt) {
  trace("interrupt");
  const result = spawnSync(
    process.env.REGPICK_TEST_WRITER,
    ["--exact", "atomic::failures::recovery_cli", "--nocapture"],
    {
      stdio: ["inherit", "pipe", "inherit"],
      env: {
        ...process.env,
        REGPICK_NATIVE_CRASH_TEST: JSON.stringify({ args, interrupt }),
      },
      encoding: "utf8",
    },
  );
  if (result.error) throw result.error;
  // Only the libtest banner precedes the CLI output. The crash driver
  // terminates directly, before libtest can print a result summary.
  process.stdout.write(result.stdout.replace(/^\r?\nrunning 1 test\r?\n/, ""));
  process.exitCode = result.status ?? 1;
} else if (preload) {
  // Bespoke Node monkeypatches still need the Node filesystem or HTTP API.
  trace("node");
  await import("./npm-cli.mjs");
} else {
  trace("rust");
  const result = spawnSync(process.env.REGPICK_NATIVE_BIN, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
