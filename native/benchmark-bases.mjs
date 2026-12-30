// Run from the checkout after npm run test:reference and cargo build --locked --release.
// Isolate each CLI run from fixture allocation and compare its full JSON report.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareCommands, nativeOptions, timed } from "../scripts/benchmark-utils.mjs";

const options = nativeOptions();
const root = await realpath(await mkdtemp(join(tmpdir(), "regpick-originals-")));
const doctor = ["doctor", "--bases", "--json"];
const merge = ["update", "--merge", "--dry-run", "--json"];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function measure(sizeMiB, storage) {
  const cwd = join(root, storage + sizeMiB);
  const bytes = Buffer.alloc(sizeMiB * 1024 * 1024, 97);
  bytes.write("🍂", 32767); // A code point straddles the read buffer.
  const key = hash(bytes);
  const item = {
    name: "asset",
    source: "lib.json",
    installedAt: "today",
    files: [{ path: "asset.txt", hash: key }],
  };
  await mkdir(cwd);
  await writeFile(join(cwd, "asset.txt"), "edited locally");
  if (storage === "portable") {
    item.portableBases = true;
    const dir = join(cwd, ".regpick/bases");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, key), bytes);
  } else {
    const name = "base-" + hash(key) + ".cache";
    const checksum = createHash("sha256")
      .update(name + "\n")
      .update(bytes)
      .digest("hex");
    for (const cli of Object.keys(options.commands)) {
      const dir = join(root, cli, "regpick", "v1-" + hash(cwd));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, name), [checksum + "\n", bytes], { mode: 0o600 });
    }
  }
  await writeFile(
    join(cwd, "regpick.lock.json"),
    JSON.stringify({ lockfileVersion: 5, components: { asset: item } }),
  );
  await measureCommand(cwd, doctor, storage, sizeMiB);
  if (sizeMiB > 1) {
    // Both the original and the local file exceed the merge limit.
    bytes[0] = 98;
    await writeFile(join(cwd, "asset.txt"), bytes);
    await writeFile(
      join(cwd, "lib.json"),
      JSON.stringify({
        name: "asset",
        files: [{ target: "asset.txt", content: "incoming" }],
      }),
    );
    await measureCommand(cwd, merge, storage, sizeMiB);
  }
}

async function measureCommand(cwd, args, storage, sizeMiB) {
  let expected;
  const metrics = await compareCommands(options, async (cmd, cli) => {
    const { stdout, sample } = await timed([...cmd, ...args], {
      cwd,
      env: { REGPICK_CACHE_DIR: join(root, cli) },
    });
    const output = JSON.parse(stdout);
    if (args === doctor) assert.equal(output.mergeBases.verified, 1);
    else assert.equal(output.components[0].files.details[0].mergeIssue, "too_large");
    if (expected) assert.deepEqual(output, expected);
    else expected = output;
    return sample;
  });
  console.log(
    JSON.stringify({
      command: args[0],
      storage,
      sizeMiB,
      ...metrics,
    }),
  );
}

try {
  for (const storage of ["portable", "private"]) {
    for (const size of [1, 64]) await measure(size, storage);
  }
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
