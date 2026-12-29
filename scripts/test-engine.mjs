// Mutate only the disposable installed consumer. CLI and SDK must both
// refuse a missing, incompatible or damaged platform package before I/O.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { target } from "../native/distribution.mjs";

export async function testEngine(consumer, cli) {
  const pkg = join(consumer, "node_modules", target.name);
  const manifest = join(pkg, "package.json");
  const file = join(pkg, "bin", target.bin);
  const metadata = await readFile(manifest, "utf8");
  const cwd = join(consumer, "invalid engine");
  await mkdir(cwd);
  const check = async (reason) => {
    const { stdout, exitCode } = await execa(cli, ["init", "--yes", "--json"], {
      cwd,
      reject: false,
    });
    assert.equal(exitCode, 1);
    const failure = JSON.parse(stdout);
    assert.equal(failure.schemaVersion, 1);
    assert.equal(failure.status, "error");
    assert.equal(failure.error.code, "RuntimeError");
    assert.match(failure.error.message, reason);
    assert.ok(failure.error.message.includes(target.name));
    const sdk = await execa(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { openProject, defineConfig } from "regpick";
      import { parseRegpickResult } from "regpick/result";
      import assert from "node:assert/strict";
      assert.deepEqual(defineConfig({}), {});
      const failure = await openProject().status();
      assert.equal(parseRegpickResult(JSON.stringify(failure)).status, "parsed");
      console.log(JSON.stringify(failure));
    `,
      ],
      { cwd },
    );
    assert.deepEqual(JSON.parse(sdk.stdout), failure);
    assert.deepEqual(await readdir(cwd), []);
  };
  await rename(pkg, pkg + ".absent");
  try {
    await check(/optional dependencies/);
  } finally {
    await rename(pkg + ".absent", pkg);
  }
  try {
    for (const change of [
      { version: "0.0.0" },
      { regpickNative: 2 },
      { cpu: ["other"] },
      { sha256: "0".repeat(64) },
    ]) {
      await writeFile(manifest, JSON.stringify({ ...JSON.parse(metadata), ...change }));
      await check(/incompatible/);
    }
  } finally {
    await writeFile(manifest, metadata);
  }
  await rename(file, file + ".original");
  try {
    await writeFile(file, "damaged", { mode: 0o755 });
    await check(/incompatible/);
  } finally {
    await rename(file + ".original", file);
  }
  console.log("Verified CLI and SDK refusal for missing, mismatched and corrupt native packages.");
}
