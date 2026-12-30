// Run the model replays against the workspace binary and its matching
// libtest executables. Production binaries do not expose test hooks.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { installLocal } from "../native/distribution.mjs";

const root = resolve(import.meta.dirname, "..");
import { executable } from "./drivers.ts";
const binary = await executable("regpick", "build", "--bin", "regpick");
const writer = await executable("regpick", "test", "--bin", "regpick", "--no-run");
const core = await executable("regpick_core", "test", "-p", "regpick-core", "--lib", "--no-run");
const stage = await mkdtemp(join(tmpdir(), "regpick-probes-"));
try {
  await installLocal(root, binary);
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
