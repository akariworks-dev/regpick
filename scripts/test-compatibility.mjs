// Compare the installed candidate to independent npm releases. Updating
// scripts/public-api.json alone must not silently change existing contracts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { inspectApi } from "./audit-api.mjs";

// Keep the pre-reader contracts, the first regpick/result release and
// the releases on either side of terminal conflict review and Rust migration.
const releases = {
  "0.96.12": "fc021c6a9b6cd9e12ea8a16d6fbaec9e4f4f0933253e410cdf47d03f43534d9e",
  "0.97.0": "af6fe0962530f705d70da25f0c2c0fbb30cc65e1e9c5cd4c0090f048d2f9208f",
  "0.98.0": "aca93c89a373b765063cb9482a3f75c4eb383901a1d2bca8d5c38982c593aeea",
  "0.99.0": "1ece88ac3e30973239d92c42efbf42bd0fe1d5bff56b8e292ca3ec393628f425",
  "0.99.1": "33cb6bf56a285494c3acbbd13ad7734d8342e899b44efbd5cd53630adfd42a1f",
};
const json = async (file) => JSON.parse(await readFile(file, "utf8"));

async function unpackReference(consumer, version, digest) {
  const cwd = join(consumer, "baseline-" + version);
  await mkdir(cwd);
  await execa("npm", ["pack", "--ignore-scripts", "regpick@" + version], { cwd });
  const name = "regpick-" + version + ".tgz";
  const archive = await readFile(join(cwd, name));
  assert.equal(
    createHash("sha256").update(archive).digest("hex"),
    digest,
    "Unexpected reference archive for regpick@" + version,
  );
  // Read only verified declarations and JSON. Never execute the older CLI.
  await execa("tar", ["-xzf", name], { cwd });
  return join(cwd, "package");
}

// Compile a consumer migrating its inputs. The new SDK can add outcomes
// and replace call signatures without invalidating existing project data.
// The current export list and schemas are pinned separately by audit:api.
function migration(manifest) {
  function entry(name) {
    const file = manifest.exports[name].types;
    return JSON.stringify(
      "./baseline-" + manifest.version + "/package/" + file.replace(/^\.\//, ""),
    );
  }
  return `
    import type * as Old from ${entry(".")};
    import type * as OldReview from ${entry("./review")};
    import type * as OldWrite from ${entry("./write")};
    import { defineConfig, openProject, type RegpickResult } from "regpick";
    import * as plugins from "regpick/plugin";
    import { evaluateRelease, evaluateReadiness } from "regpick/review";
    import { openWriter } from "regpick/write";

    declare const config: Old.RegpickConfigInput;
    declare const plugin: Old.RegpickPlugin;
    defineConfig(config);
    defineConfig({ plugins: [plugin] });
    const pluginApi: typeof import(${entry("./plugin")}) = plugins;

    declare const options: Old.RegpickOptions;
    declare const request: Old.ProjectRequest;
    declare const reference: Old.ProjectReference;
    declare const consent: OldWrite.WriteConsent;
    openProject(options).plan(request);
    openWriter(options).apply(reference, consent);

    // Every old v1 result must fit the current reader's declared domain.
    declare const savedResult: Old.RegpickResult;
    const result: RegpickResult = savedResult;

    declare const roster: readonly OldReview.ReviewProject[];
    declare const approval: OldReview.RevisionApproval;
    const policy = { candidate: approval.candidateId, approval };
    evaluateRelease(roster, policy);
    evaluateReadiness(roster, policy);
  `;
}

export async function testCompatibility(consumer) {
  const checks = [];
  const candidate = join(consumer, "node_modules", "regpick");
  const schemas = ["regpick.config.schema.json", "regpick.registry.schema.json"];
  for (const [version, digest] of Object.entries(releases)) {
    const reference = await unpackReference(consumer, version, digest);
    const manifest = await json(join(reference, "package.json"));
    assert.equal(manifest.version, version);
    for (const name of schemas) {
      assert.deepEqual(
        await json(join(candidate, name)),
        await json(join(reference, name)),
        "Review existing project files from regpick@" + version + " against " + name,
      );
    }
    const check = join(consumer, "migration-" + version + ".mts");
    await writeFile(check, migration(manifest));
    checks.push(check);
  }
  await inspectApi(candidate, checks);
  console.log(
    "Verified project, plugin, result and review inputs from regpick " +
      Object.keys(releases).join(", ") +
      ".",
  );
}
