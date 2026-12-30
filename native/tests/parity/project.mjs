// Compare public process behaviour against the pinned npm 0.99.1 CLI. Both
// commands see the same project and cache. No registry network is required.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRegpickResult } from "../../../dist/result.mjs";
import { publicPackage } from "../../manifest.mjs";

import { bin, parseRegpickResult as parseLegacy } from "../../../verification/legacy/index.mjs";
export const version = publicPackage().version;
export const referenceVersion = "0.99.1";
const native =
  process.env.REGPICK_NATIVE_BIN ??
  fileURLToPath(
    new URL(
      "../../../target/debug/regpick" + (process.platform === "win32" ? ".exe" : ""),
      import.meta.url,
    ),
  );
const hash = (value) => createHash("sha256").update(value).digest("hex");

export function readSharedResult(stdout) {
  const report = parseRegpickResult(stdout);
  assert.equal(report.status, "parsed", stdout);
  assert.equal(parseLegacy(stdout).status, "parsed", stdout);
  return report;
}

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "regpick-parity-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (name, value) =>
    writeFileSync(
      join(cwd, name),
      typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value),
    );
  const run = (binary, ...args) => {
    const { status, signal, stdout, stderr, error } = spawnSync(binary, args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        REGPICK_CACHE_DIR: join(root, "cache"),
      },
    });
    assert.ifError(error);
    assert.equal(signal, null);
    return { status, stdout, stderr };
  };
  const compare = (...args) => {
    const expected = run(process.execPath, bin, ...args, "--json");
    const actual = run(native, ...args, "--json");
    const report = readSharedResult(actual.stdout);
    assert.equal(parseRegpickResult(expected.stdout).status, "parsed", expected.stdout);
    assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout), args.join(" "));
    assert.equal(actual.status, expected.status, actual.stderr);
    assert.equal(actual.stderr, "");
    return report;
  };
  return { write, compare, cwd, run };
}

async function fixtureServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return "http://127.0.0.1:" + server.address().port;
}

export { bin, native, project, hash, fixtureServer };
