// Exercise the existing project suite in an isolated checkout. The tests,
// fixtures and assertions remain unchanged. Redirect the CLI, read-only
// client and command helper only in the temporary copy.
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
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { buildSdk } from "../sdk/build.mjs";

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
    "website/src/data",
    "scripts",
    "verification",
  ]) {
    await cp(join(root, name), join(work, name), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(work, "node_modules"), "junction");
  await buildSdk(work);
  await symlink(
    binary,
    join(work, "bin", process.platform === "win32" ? "regpick.exe" : "regpick"),
  );
  await writeFile(
    join(work, "src/config.ts"),
    'export {createRegpick, defineConfig, openProject} from "../dist/sdk/config.mjs";',
  );
  await writeFile(join(work, "src/write.ts"), 'export {openWriter} from "../dist/sdk/write.mjs";');
  await rename(join(work, "src/review.ts"), join(work, "src/review-remaining.ts"));
  await writeFile(
    join(work, "src/review.ts"),
    'export * from "./review-remaining.js"; export {summarizeUpdate,summarizeProject,summarizeCandidate,summarizeReadiness,reviewProvenance,summarizeProvenance,pluginId,comparePluginVersions} from "../dist/sdk/review.mjs";',
  );
  const cli = join(work, "dist/index.mjs");
  await rename(cli, join(work, "dist/npm-cli.mjs"));
  await copyFile(join(import.meta.dirname, "upstream-entry.mjs"), cli);
  await copyFile(
    join(import.meta.dirname, "upstream-command.mjs"),
    join(work, "src/__tests__/helpers/command.ts"),
  );
  const trace = join(work, "processes.log");
  const result = await execa(
    process.execPath,
    [
      join(root, "node_modules/vitest/vitest.mjs"),
      "run",
      ...(process.argv.slice(2).some((option) => option.startsWith("src/"))
        ? []
        : [
            "src/__tests__/e2e",
            "src/__tests__/examples.test.ts",
            "src/__tests__/bootstrap.test.ts",
            "src/__tests__/updateConflicts.test.ts",
          ]),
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
  const calls = (
    await readFile(trace, "utf8").catch((e) => {
      if (e.code === "ENOENT" && process.argv.length > 2) return "";
      throw e;
    })
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const native = calls.filter((kind) => kind === "rust").length;
  const interrupts = calls.filter((kind) => kind === "interrupt").length;
  const commands = calls.filter((kind) => kind === "command").length;
  const node = calls.filter((kind) => kind === "node").length;
  assert.equal(native + commands + interrupts + node, calls.length, "Unexpected test driver");
  if (process.argv.length === 2) {
    assert.ok(native > 0, "Expected calls to the Rust CLI");
    assert.ok(commands > 0, "Expected calls to the Rust command handler");
    assert.ok(interrupts > 0, "Expected interruptions of the Rust writer");
  }
  console.log(
    "CLI processes • Rust " +
      native +
      " • Rust command results " +
      commands +
      " • Rust with interruption " +
      interrupts +
      " • Node with test preloads " +
      node,
  );
} finally {
  await rm(work, { force: true, recursive: true, maxRetries: 3 });
}
