// Measure the writer and recovery on real files outside the fixture process.
// Run after npm run test:reference and cargo build --locked --release. Requires GNU time.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { compareCommands, nativeOptions, timed } from "../scripts/benchmark-utils.mjs";

const participants = nativeOptions();
const root = await mkdtemp(join(tmpdir(), "regpick-backup-"));
const remove = ["remove", "asset", "--yes"];
const recover = ["init", "--yes"];
const file = "asset.bin";
const lock = "regpick.lock.json";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function scenario(size, undo) {
  const bytes = Buffer.alloc(size * 1024 * 1024, 0xff);
  const digest = hash(bytes);
  const state = JSON.stringify({
    lockfileVersion: 5,
    components: {
      asset: {
        name: "asset",
        source: "lib.json",
        installedAt: "before",
        files: [{ path: file, hash: digest }],
      },
    },
  });
  const metrics = await compareCommands(participants, async (cmd) => {
    const tmp = await mkdtemp(join(root, "trial-"));
    const cwd = join(tmp, "project");
    await mkdir(cwd);
    const options = {
      cwd,
      env: { TMPDIR: tmp, TEMP: tmp, TMP: tmp, REGPICK_CACHE_DIR: join(tmp, "cache") },
    };
    const target = join(cwd, file);
    const lockfile = join(cwd, lock);
    await writeFile(target, bytes);
    await writeFile(lockfile, state);
    if (undo) {
      // Interrupt the same 0.99.1 writer for all readers after the removal,
      // when the journal still authorizes rollback and the backup is needed.
      const interrupted = await execa(
        process.execPath,
        ["--import", join(root, "stop.mjs"), participants.legacy, ...remove],
        { ...options, reject: false },
      );
      assert.equal(interrupted.exitCode, 86, interrupted.stderr);
      assert.ok(!(await readdir(cwd)).includes(file));
    }
    const { sample } = await timed([...cmd, ...(undo ? recover : remove)], options);
    if (undo) {
      assert.equal(hash(await readFile(target)), digest);
      assert.equal(await readFile(lockfile, "utf8"), state);
    } else {
      assert.ok(!(await readdir(cwd)).includes(file));
      assert.deepEqual(JSON.parse(await readFile(lockfile, "utf8")).components, {});
    }
    assert.ok(!(await readdir(cwd)).includes(".regpick-journal.json"));
    assert.ok(!(await readdir(tmp)).some((name) => name.endsWith(".bak")));
    await rm(tmp, { recursive: true });
    return sample;
  });
  console.log(
    JSON.stringify({
      operation: undo ? "recover" : "remove",
      sizeMiB: size,
      ...metrics,
    }),
  );
}

try {
  await writeFile(
    join(root, "stop.mjs"),
    [
      'import fs from "node:fs/promises";',
      'import {syncBuiltinESMExports} from "node:module";',
      'import {basename} from "node:path";',
      "const unlink = fs.unlink;",
      'fs.unlink = async p=>{await unlink(p); if (basename(p)==="asset.bin") process.exit(86)};',
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  for (const size of [1, 64]) for (const undo of [false, true]) await scenario(size, undo);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
