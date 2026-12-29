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

function comparison(entries, manifest, commands) {
  const installs = ["add", "update"];
  const operations = [...installs, "track", "remove"];
  // Exercise generic aliases at each old call site as well as their defaults.
  const parameters = new Map([
    ["RegpickResponse", commands],
    ["ConflictReview", installs],
    ["ProjectDraft", installs],
    ["ProjectPlan", operations],
    ["ProjectReference", operations],
  ]);
  const lines = [
    "type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;",
    "type Check<T extends true> = T;",
  ];
  for (const [i, { specifier, values, types }] of entries.entries()) {
    const path = manifest.exports["." + specifier.slice(manifest.name.length)].types;
    const previous = "./baseline-" + manifest.version + "/package/" + path.replace(/^\.\//, "");
    lines.push("import type * as Old" + i + " from " + JSON.stringify(previous) + ";");
    lines.push("import type * as New" + i + " from " + JSON.stringify(specifier) + ";");
    const previousType = "Old" + i;
    const currentType = "New" + i;
    function compare(expression) {
      const pair = [previousType, currentType].map(expression);
      lines.push("type Contract" + lines.length + " = Check<Same<" + pair.join(", ") + ">>;");
    }
    for (const name of values) {
      if (name === "openProject") {
        compare((api) => "Parameters<typeof " + api + ".openProject>");
        for (const api of [previousType, currentType]) {
          lines.push(
            "declare const project" + api + ": ReturnType<typeof " + api + ".openProject>;",
          );
          lines.push(
            "type Return" + api + " = Check<Same<typeof project" + api + ", " + api + ".Project>>;",
          );
        }
      } else compare((api) => "typeof " + api + "." + name);
    }
    for (const name of types) {
      if (name === "Project") {
        // TypeScript cannot relate plan<K>'s conditional return type across
        // even two identical copies of 0.96.12. Instantiate it at every kind.
        compare((api) => "Omit<" + api + '.Project, "plan">');
        const kinds = operations.map((key) => JSON.stringify(key));
        for (const kind of [...kinds, kinds.join(" | ")])
          compare((api) => "typeof project" + api + ".plan<" + kind + ">");
        continue;
      }
      if (name !== "RegpickResponse") compare((api) => api + "." + name);
      for (const key of parameters.get(name) ?? [])
        compare((api) => api + "." + name + "<" + JSON.stringify(key) + ">");
    }
  }
  return lines.join("\n") + "\n";
}

async function prepareReference(consumer, version, digest) {
  const reference = await unpackReference(consumer, version, digest);
  const manifest = await json(join(reference, "package.json"));
  assert.equal(manifest.version, version);
  const baseline = await inspectApi(reference);
  const schema = await json(join(reference, "regpick.result.schema.json"));
  const commands = schema.anyOf.flatMap((s) => s.properties.command?.enum ?? []);
  assert.equal(new Set(commands).size, 10, "Expected every " + version + " command");
  const check = join(consumer, "compatibility-" + version + ".mts");
  await writeFile(check, comparison(baseline.entries, manifest, commands));
  return { version, baseline, check };
}

function compareExports({ version, baseline }, next) {
  for (const [path, hash] of Object.entries(baseline.schemas)) {
    assert.equal(next.schemas[path], hash, "Review compatibility with " + version + " for " + path);
  }
  for (const entry of baseline.entries) {
    const current = next.entries.find((e) => e.specifier === entry.specifier);
    assert(current, "Missing " + entry.specifier);
    for (const kind of ["values", "types"]) {
      for (const name of entry[kind]) {
        assert(current[kind].includes(name), entry.specifier + ": changed export kind for " + name);
      }
    }
  }
  console.log("Verified existing declarations and JSON schemas against regpick@" + version + ".");
}

export async function testCompatibility(consumer) {
  const references = [];
  for (const [version, digest] of Object.entries(releases))
    references.push(await prepareReference(consumer, version, digest));
  const next = await inspectApi(
    join(consumer, "node_modules", "regpick"),
    references.map(({ check }) => check),
  );
  for (const reference of references) compareExports(reference, next);
}
