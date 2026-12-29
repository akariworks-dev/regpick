import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execa } from "execa";
import { test } from "vitest";
import { nextCandidate } from "./next.mjs";

const latest = "0.97.0";
const next = "0.98.0-rc.1";
const bytes = Buffer.from("the reviewed release candidate");
const platform = Buffer.from("the reviewed engine");
const candidate = nextCandidate(next, latest, bytes, platform);

test("refuse a tag-only package test without an independently reviewed archive", async () => {
  const result = await execa(
    process.execPath,
    ["scripts/test-package.mjs", "--verify-next", latest],
    {
      reject: false,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /--verify-next requires the reviewed --archive/);
});

test("require exact and separate release and prerelease versions", () => {
  for (const version of ["latest", "next", "^0.97.0", "v0.97.0", latest])
    assert.throws(() => nextCandidate(version, latest, bytes, platform));
  for (const version of ["latest", "0.97", next])
    assert.throws(() => nextCandidate(next, version, bytes, platform));
});

test("check both tags before and after the candidate install", () => {
  for (const stage of ["before", "after"]) {
    candidate.checkTags({ latest, next }, stage);
    for (const tags of [{ latest }, { next }, { latest, next: latest }, { latest: next, next }])
      assert.throws(() => candidate.checkTags(tags, stage), new RegExp(stage));
  }
});

test("matching npm tags alone cannot authorize different or unverified bytes", () => {
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const root = { version: next, integrity };
  const engine = {
    version: next,
    integrity: "sha512-" + createHash("sha512").update(platform).digest("base64"),
  };
  candidate.checkInstall(root, engine);
  for (const entry of [
    undefined,
    { version: next },
    { version: latest, integrity },
    { version: next, integrity: integrity + "x" },
  ]) {
    assert.throws(() => candidate.checkInstall(entry, engine));
    assert.throws(() => candidate.checkInstall(root, entry));
  }
});
