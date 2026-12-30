import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { dependencies } from "../../native/manifest.mjs";
import { expectedFiles } from "./artifacts.mjs";

const repo = "akariworks-dev/regpick";
export const registry = "https://registry.npmjs.org";
const digest = (data, hash, format) => createHash(hash).update(data).digest(format);

export function filename(version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  return "regpick-" + version + ".tgz";
}

export function checksum(version, data) {
  return sum(filename(version), data);
}

function sum(file, data) {
  return digest(data, "sha256", "hex") + "  " + file + "\n";
}

export async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok)
    throw Object.assign(Error(url + " returned HTTP " + response.status), {
      status: response.status,
    });
  return Buffer.from(await response.arrayBuffer());
}

export function packageIndex(name) {
  return registry + "/" + name.replace("/", "%2f");
}

export function metadata(name, version) {
  return packageIndex(name) + "/" + version;
}

export async function verifyNpm(name, version, data, get = download) {
  const pkg = JSON.parse(await get(metadata(name, version)));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  const file = name.split("/").at(-1) + "-" + version + ".tgz";
  const url = registry + "/" + name + "/-/" + file;
  assert.equal(pkg.dist.tarball, url);
  assert.equal(
    pkg.dist.integrity,
    "sha512-" + digest(data, "sha512", "base64"),
    "npm integrity mismatch",
  );
  assert.ok(data.equals(await get(url)), "npm download differs from " + file);
  return pkg;
}

// Historical releases had just the main tarball. For native releases all
// five scoped packages must match their registry bytes before any upload.
async function bundle(version, read, get) {
  const file = filename(version);
  const root = await read(file);
  const pkg = await verifyNpm("regpick", version, root, get);
  const entries = [[file, root]];
  if (pkg.regpickNative !== undefined || pkg.optionalDependencies !== undefined) {
    assert.equal(pkg.regpickNative, 1);
    assert.deepEqual(pkg.optionalDependencies, dependencies(version));
    for (const item of expectedFiles(version)) {
      if (item.name === "regpick") continue;
      const data = await read(item.file);
      const platform = await verifyNpm(item.name, version, data, get);
      assert.equal(platform.regpickNative, 1);
      entries.push([item.file, data]);
    }
  }
  const sums = Buffer.from(entries.map(([name, bytes]) => sum(name, bytes)).join(""));
  return { entries, sums };
}

const releaseRoot = (tag) => "https://github.com/" + repo + "/releases/download/" + tag + "/";

export async function audit(version, get = download) {
  const root = releaseRoot("v" + version);
  const { sums } = await bundle(version, (name) => get(root + name), get);
  assert.ok(sums.equals(await get(root + "SHA256SUMS")), "SHA256SUMS mismatch");
}

function github(...args) {
  return execFileSync("gh", ["release", ...args, "--repo", repo], { encoding: "utf8" });
}

// Re-running after a partial upload may add missing assets, never replace them.
export async function attach(version, dir, gh = github, get = download) {
  const { entries, sums } = await bundle(version, (name) => readFile(join(dir, name)), get);
  const tag = "v" + version;
  const release = JSON.parse(gh("view", tag, "--json", "tagName,isDraft,assets"));
  assert.equal(release.tagName, tag);
  assert.equal(release.isDraft, false);
  await writeFile(join(dir, "SHA256SUMS"), sums);
  const missing = [];
  for (const [name, bytes] of [...entries, ["SHA256SUMS", sums]]) {
    if (release.assets.some((asset) => asset.name === name)) {
      const existing = await get(releaseRoot(tag) + name);
      assert.ok(bytes.equals(existing), "Refusing to overwrite " + name);
    } else {
      missing.push(join(dir, name));
    }
  }
  if (missing.length) gh("upload", tag, ...missing);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, version, dir] = process.argv.slice(2);
  if (command === "audit") await audit(version);
  else if (command === "attach") await attach(version, dir);
  else throw Error("Expected audit VERSION or attach VERSION DIRECTORY");
  console.log("Verified release " + version + " against npm (" + command + ").");
}
