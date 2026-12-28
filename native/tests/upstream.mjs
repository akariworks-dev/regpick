// Exercise the existing project suite in an isolated checkout. The tests,
// fixtures and JS SDK remain unchanged. Redirect only the CLI entry point,
// never the checkout's dist/ or any module used by the released package.
import assert from "node:assert/strict";
import {
  copyFile,
  cp,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";

const root = resolve(import.meta.dirname, "../..");
const binary = await realpath(
  process.env.REGPICK_NATIVE_BIN ??
    join(root, "target/debug", process.platform === "win32" ? "regpick.exe" : "regpick"),
);
// Ask Cargo for the test executable. The regular CLI contains no fault hooks.
const { stdout } = await execa(
  "cargo",
  ["test", "--locked", "--bin", "regpick", "--no-run", "--message-format=json"],
  { cwd: root },
);
const driver = stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find(
    (message) =>
      message.reason === "compiler-artifact" &&
      message.target.name === "regpick" &&
      message.profile.test &&
      message.executable,
  );
assert.ok(driver, "Missing Rust test writer");
const work = await mkdtemp(join(tmpdir(), "regpick-interop-"));
try {
  const files = (await readdir(root)).filter((name) => name.endsWith(".json"));
  for (const name of [
    ...files,
    "vitest.config.ts",
    "src",
    "bin",
    "dist",
    "examples",
    "scripts",
    "verification",
  ]) {
    await cp(join(root, name), join(work, name), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(work, "node_modules"), "junction");
  const cli = join(work, "dist/index.mjs");
  await rename(cli, join(work, "dist/npm-cli.mjs"));
  await copyFile(join(import.meta.dirname, "upstream-entry.mjs"), cli);
  const trace = join(work, "processes.log");
  const result = await execa(
    process.execPath,
    [
      join(root, "node_modules/vitest/vitest.mjs"),
      "run",
      "src/__tests__/e2e",
      "--maxWorkers=2",
      "--testTimeout=40000",
      ...process.argv.slice(2),
    ],
    {
      cwd: work,
      stdio: "inherit",
      reject: false,
      env: {
        SKIP_BUILD: "1",
        REGPICK_NATIVE_BIN: binary,
        REGPICK_TEST_TRACE: trace,
        REGPICK_TEST_WRITER: driver.executable,
      },
    },
  );
  assert.equal(result.exitCode, 0, "CLI interoperability tests failed");
  const calls = (await readFile(trace, "utf8")).trim().split("\n");
  const native = calls.filter((kind) => kind === "rust").length;
  const interrupts = calls.filter((kind) => kind === "interrupt").length;
  assert.ok(native > 0, "Expected calls to the Rust CLI");
  if (process.argv.length === 2)
    assert.ok(interrupts > 0, "Expected interruptions of the Rust writer");
  console.log(
    "CLI processes • Rust " +
      native +
      " • Rust with interruption " +
      interrupts +
      " • Node with test preloads " +
      (calls.length - native - interrupts),
  );
} finally {
  await rm(work, { force: true, recursive: true, maxRetries: 3 });
}
