// Run the model replays against the workspace binary and its matching
// libtest executables. Production binaries do not expose test hooks.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { buildSdk } from "../native/sdk/build.mjs";

const root = resolve(import.meta.dirname, "..");
async function executable(name, ...args) {
  const { stdout } = await execa("cargo", [...args, "--locked", "--message-format=json"], {
    cwd: root,
    stderr: "inherit",
  });
  const targets = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(
      (msg) => msg.reason === "compiler-artifact" && msg.target.name === name && msg.executable,
    );
  assert.equal(targets.length, 1, "Missing or ambiguous executable " + name);
  return targets[0].executable;
}
const binary = await executable("regpick", "build", "--bin", "regpick");
const writer = await executable("regpick", "test", "--bin", "regpick", "--no-run");
const core = await executable("regpick_core", "test", "-p", "regpick-core", "--lib", "--no-run");
const stage = await mkdtemp(join(tmpdir(), "regpick-probes-"));
try {
  await mkdir(join(stage, "bin"));
  await symlink(
    binary,
    join(stage, "bin", process.platform === "win32" ? "regpick.exe" : "regpick"),
  );
  await buildSdk(stage);
  await execa(
    process.execPath,
    ["--import", "tsx", "verification/verify.ts", ...process.argv.slice(2)],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        REGPICK_NATIVE_BIN: binary,
        REGPICK_TEST_WRITER: writer,
        REGPICK_TEST_CORE: core,
        REGPICK_TEST_SDK: join(stage, "dist/sdk"),
        TMPDIR: stage,
        TMP: stage,
        TEMP: stage,
        REGPICK_CACHE_DIR: join(stage, "cache"),
      },
    },
  );
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 3 });
}
