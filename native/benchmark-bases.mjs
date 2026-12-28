// Run from the checkout after npm run build and cargo build --locked --release.
// Isolate each CLI run from fixture allocation and compare its full JSON report.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";

const rust = resolve(process.argv[2] ?? "target/release/regpick");
const time = process.env.REGPICK_TIME_BIN ?? "/usr/bin/time";
const root = await realpath(await mkdtemp(join(tmpdir(), "regpick-originals-")));
const cache = join(root, "cache");
const args = ["doctor", "--bases", "--json"];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const median = (values) => +values.toSorted((a, b) => a - b)[1].toFixed(2);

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
    const dir = join(cache, "regpick", "v1-" + hash(cwd));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = "base-" + hash(key) + ".cache";
    const checksum = createHash("sha256")
      .update(name + "\n")
      .update(bytes)
      .digest("hex");
    await writeFile(join(dir, name), [checksum + "\n", bytes], { mode: 0o600 });
  }
  await writeFile(
    join(cwd, "regpick.lock.json"),
    JSON.stringify({ lockfileVersion: 5, components: { asset: item } }),
  );
  const options = { cwd, env: { REGPICK_CACHE_DIR: cache } };
  const expected = JSON.parse(
    (await execa(process.execPath, [resolve("bin/regpick.js"), ...args], options)).stdout,
  );
  assert.equal(expected.mergeBases.verified, 1);
  const log = join(root, "rss");
  const elapsed = [];
  const memory = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const result = await execa(time, ["-o", log, "-f", "%M", rust, ...args], options);
    elapsed.push(performance.now() - start);
    assert.deepEqual(JSON.parse(result.stdout), expected);
    const mib = Number(await readFile(log, "utf8")) / 1024;
    assert.ok(mib > 0, "GNU time must report peak RSS");
    memory.push(mib);
  }
  console.log(
    JSON.stringify({ storage, sizeMiB, medianMs: median(elapsed), medianPeakMiB: median(memory) }),
  );
}

try {
  for (const storage of ["portable", "private"]) {
    for (const size of [1, 64]) await measure(size, storage);
  }
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
