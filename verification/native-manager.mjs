// POSIX test shim for the fetch interruption. A Node preload cannot
// observe children of the Rust CLI. Run the existing observer beside the
// actual manager and pass its status (including signals) back to Rust.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { basename, delimiter, dirname } from "node:path";

const [, executable, ...args] = process.argv;
const manager = basename(executable);
const [shim, ...path] = process.env.PATH.split(delimiter);
assert.equal(shim, dirname(executable));
assert.equal(process.env.REGPICK_TEST_INTERRUPT, "fetch");
assert.ok(["npm", "pnpm", "yarn", "bun"].includes(manager));
process.env.PATH = path.join(delimiter);
if (args.includes("-D")) await import("./interrupt-manager.mjs");
const child = spawn(manager, args, { stdio: "inherit" });
const [code, signal] = await once(child, "close");
if (signal) process.kill(process.pid, signal);
else process.exitCode = code;
