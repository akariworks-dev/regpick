// Called only by the manually requested, version-matched release job.
// Never build, install or execute the tested package under write credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { download, filename, metadata, packageIndex, registry, verifyNpm } from "./archive.mjs";
import { expectedFiles, verifyArtifacts } from "./artifacts.mjs";

export function checkSource(run, sha, repository) {
  assert.equal(run.path, ".github/workflows/pull-request.yml");
  assert.equal(run.repository.full_name, repository);
  assert.equal(run.head_repository.full_name, repository);
  assert.equal(run.head_sha, sha);
  assert.equal(run.head_branch, "main");
  assert.equal(run.event, "push");
  assert.equal(run.conclusion, "success");
}

function stable(version) {
  filename(version);
  return version.split(".").map(BigInt);
}

async function published(item, data, get) {
  const url = metadata(item.name, item.version);
  let pkg;
  try {
    pkg = await get(url);
  } catch (error) {
    if (error.status === 404) return;
    throw error;
  }
  return verifyNpm(item.name, item.version, data, (other) => (other === url ? pkg : get(other)));
}

// npm install resolves optional dependencies from the package index. It
// can lag behind both the exact-version endpoint and the tarball.
async function listed(pkg, get) {
  if (pkg.name === "regpick") return true; // Verified by the clean consumer.
  const index = JSON.parse(await get(packageIndex(pkg.name)));
  const entry = index.versions[pkg.version];
  if (!entry) return false;
  assert.equal(entry.name, pkg.name);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.dist.integrity, pkg.dist.integrity);
  assert.equal(entry.dist.tarball, pkg.dist.tarball);
  return true;
}

async function pendingPackages(items, { get, read }) {
  const version = items.at(-1).version;
  const next = stable(version);
  assert.deepEqual(
    items.map(({ name, file, version }) => ({ name, file, version })),
    expectedFiles(version).map((item) => ({ ...item, version })),
  );
  const latest = stable(JSON.parse(await get(registry + "/regpick/latest")).version);
  const changed = next.findIndex((v, i) => v !== latest[i]);
  assert.ok(changed < 0 || next[changed] > latest[changed], "Refusing to move latest backwards");

  // Check all conflicts before the first write. A partially completed
  // release may be resumed only with the identical six tested archives.
  const pending = [];
  for (const item of items) {
    const pkg = await published(item, await read(item), get);
    if (!pkg) pending.push(item);
    else assert.ok(await listed(pkg, get), "Missing npm index entry for " + pkg.name);
  }
  assert.ok(
    changed >= 0 || !pending.some((item) => item.name === "regpick"),
    "Registry metadata for latest is inconsistent.",
  );
  return pending;
}

// npm can accept an upload several minutes before the exact version and
// its tarball become public. Retry reads only. A mismatch is always fatal.
async function confirmPublication(item, data, get, wait) {
  let remaining = 10 * 60_000;
  let delay = 5_000;
  let pkg;
  while (true) {
    try {
      pkg ??= await published(item, data, get);
      if (pkg && (await listed(pkg, get))) return;
    } catch (error) {
      // A missing tarball or index is transient only after our upload.
      // During preflight the same 404 blocks publication.
      if (error.status !== 404) throw error;
    }
    if (remaining === 0) throw new Error("Missing registry confirmation for " + item.name);
    const pause = Math.min(delay, remaining);
    await wait(pause);
    remaining -= pause;
    delay = Math.min(2 * delay, 30_000);
  }
}

export async function promote(items, { get, read, publish, wait }) {
  const pending = await pendingPackages(items, { get, read });
  for (const item of pending) {
    await publish(item);
    await confirmPublication(item, await read(item), get, wait);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, VERSION, SOURCE_RUN } =
    process.env;
  assert.equal(GITHUB_ACTIONS, "true");
  assert.equal(GITHUB_REPOSITORY, "akariworks-dev/regpick");
  assert.equal(GITHUB_REF, "refs/heads/main");
  assert.match(SOURCE_RUN, /^[1-9][0-9]*$/);
  filename(VERSION);
  const api = (path) =>
    JSON.parse(execFileSync("gh", ["api", "repos/" + GITHUB_REPOSITORY + "/" + path]));
  checkSource(api("actions/runs/" + SOURCE_RUN), GITHUB_SHA, GITHUB_REPOSITORY);
  assert.equal(api("git/ref/heads/main").object.sha, GITHUB_SHA);
  const verified = api(
    "actions/workflows/native.yml/runs?event=push&branch=main&status=success&head_sha=" +
      GITHUB_SHA,
  );
  assert.ok(
    verified.workflow_runs.some(
      (run) => run.head_sha === GITHUB_SHA && run.conclusion === "success",
    ),
    "Rust and Verus checks must pass on this commit.",
  );
  if (process.argv[2] === "--check-source") {
    console.log("Verified the source run, current main and Rust checks.");
    process.exit(0);
  }
  const dir = resolve(process.argv[2]);
  const items = verifyArtifacts(dir);
  assert.equal(items.at(-1).version, VERSION);
  const read = (item) => readFile(resolve(dir, item.file));
  if (process.env.PUBLISH_VERSION !== undefined) {
    assert.equal(process.env.PUBLISH_VERSION, VERSION);
    await promote(items, {
      get: download,
      read,
      wait: delay,
      publish: (item) =>
        execFileSync(
          "npm",
          [
            "publish",
            resolve(dir, item.file),
            "--ignore-scripts",
            "--access",
            "public",
            "--provenance",
            "--registry=" + registry,
          ],
          { stdio: "inherit" },
        ),
    });
  } else {
    const pending = await pendingPackages(items, { get: download, read });
    console.log(
      "Dry run. Verified all six archives. Pending packages:",
      pending.map((i) => i.name),
    );
  }
}
