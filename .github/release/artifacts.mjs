// Read-only gate shared by aggregation and publishing. No package code
// runs under a publisher identity. Inputs are never extracted to disk.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { filename, platformManifest, publicPackage } from "../../native/manifest.mjs";
import { matchesArchitecture, sha256, targets } from "../../src/platform.ts";

export function expectedFiles(version) {
  return [...targets.map((t) => t.name), "regpick"].map((name) => ({
    name,
    file: filename(name, version),
  }));
}

export function inspect(dir, pkg, target) {
  const name = target ? target.name : pkg.name;
  const file = filename(name, pkg.version);
  const archive = join(dir, file);
  assert.ok(lstatSync(archive).isFile() && lstatSync(archive + ".sha256").isFile());
  const digest = sha256(archive);
  assert.equal(readFileSync(archive + ".sha256", "utf8"), digest + "  " + file + "\n");
  const tar = (flags, ...args) =>
    execFileSync("tar", [flags, file, ...args], { cwd: dir, maxBuffer: 128 * 1024 * 1024 });
  const list = tar("-tzf").toString().trimEnd().split(/\r?\n/);
  const modes = tar("-tvzf").toString().trimEnd().split(/\r?\n/);
  assert.equal(modes.length, list.length);
  for (const [i, line] of modes.entries()) {
    assert.ok(line.startsWith("-"), "Only regular files may be shipped");
    if (target?.os !== "win32") {
      const expected =
        list[i] === "package/bin/" + (target?.bin ?? "regpick.js") ? "-rwxr-xr-x" : "-rw-r--r--";
      assert.equal(line.slice(0, 10), expected, "Unexpected permissions on " + list[i]);
    }
  }
  assert.equal(new Set(list).size, list.length, "Duplicate file in " + file);
  for (const entry of list) {
    assert.match(entry, /^package\/[a-zA-Z0-9._/-]+$/);
    assert.ok(
      !entry.split("/").some((part) => ["", ".", "..", "node_modules"].includes(part)),
      entry,
    );
  }
  const bytes = (path) => tar("-xOzf", "package/" + path);
  const metadata = JSON.parse(bytes("package.json"));
  if (target) {
    assert.deepEqual(
      list.sort(),
      [
        "package/LICENSE",
        "package/THIRD_PARTY_NOTICES.txt",
        "package/bin/" + target.bin,
        "package/package.json",
      ].sort(),
    );
    const notices = bytes("THIRD_PARTY_NOTICES.txt").toString();
    assert.match(notices, /^reqwest \S+ \(/m);
    assert.match(notices, /^https:\/\/static\.crates\.io\/crates\/reqwest\/reqwest-\S+\.crate$/m);
    for (const [, name, version] of notices.matchAll(/^([\w-]+) (\S+) \(MPL-2\.0\)$/gm))
      assert.ok(
        notices.includes(
          "https://static.crates.io/crates/" + name + "/" + name + "-" + version + ".crate",
        ),
      );
    const executable = bytes("bin/" + target.bin);
    assert.ok(matchesArchitecture(executable, target), "Wrong executable architecture for " + name);
    const hash = createHash("sha256").update(executable).digest("hex");
    assert.deepEqual(metadata, platformManifest(pkg, target, hash));
  } else {
    assert.deepEqual(metadata, pkg);
    for (const entry of [
      "LICENSE",
      "README.md",
      "dist/index.mjs",
      "dist/nativeHost.mjs",
      "dist/licenses/effect/LICENSE",
      "dist/licenses/effect/THIRD_PARTY_NOTICES.md",
      "dist/licenses/jsonc-parser/LICENSE.md",
      "dist/licenses/shadcn/LICENSE.md",
      "bin/regpick.js",
      ...Object.values(pkg.exports).flatMap((e) =>
        typeof e === "string" ? [e] : Object.values(e),
      ),
    ]) {
      assert.ok(list.includes("package/" + entry.replace(/^\.\//, "")), "Missing " + entry);
    }
    for (const entry of list)
      assert.match(
        entry,
        /^package\/(?:dist\/|bin\/regpick\.js$|regpick\.[a-z]+\.schema\.json$|(?:package\.json|README\.md|LICENSE)$)/,
      );
  }
  return { name, version: pkg.version, file, digest };
}

export function verifyArtifacts(dir) {
  const pkg = publicPackage();
  const files = expectedFiles(pkg.version).flatMap(({ file }) => [file, file + ".sha256"]);
  assert.deepEqual(
    readdirSync(dir).sort(),
    files.sort(),
    "Expected exactly the CLI, every platform and all SHA-256 files",
  );
  return [...targets, undefined].map((target) => inspect(dir, pkg, target));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const item of verifyArtifacts(process.argv[2])) console.log(item.digest + "  " + item.file);
}
