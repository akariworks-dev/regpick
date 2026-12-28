// Loaded only from the temporary dist/ created by upstream.mjs.
// A Node preload intercepts JS filesystem or HTTP calls in the same
// process. Keep that invocation in JS, including for interrupted writes.
// Ordinary commands and retries go to Rust regardless of their outcome.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const preload = process.execArgv.some((arg) => /^--(?:import|require)(?:=|$)/.test(arg));
appendFileSync(process.env.REGPICK_TEST_TRACE, preload ? "node\n" : "rust\n");
if (preload) {
  await import("./npm-cli.mjs");
} else {
  const result = spawnSync(process.env.REGPICK_NATIVE_BIN, process.argv.slice(2), {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
