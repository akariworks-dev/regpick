// Build the release engine and JS adapter first. Measure CLI entry, including
// startup and parsing, against synthetic sources on the local machine.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { benchmarkWorkspace } from "./benchmark-workspace.mjs";
import { referenceBin } from "../verification/legacy/cli.ts";
import { installedPair, runCount, summarize, timed, trials } from "./benchmark-utils.mjs";

const { values } = parseArgs({
  options: {
    local: { type: "boolean" },
    workspace: { type: "boolean" },
    transitive: { type: "boolean" },
    pnpm: { type: "boolean" },
    json: { type: "boolean" },
    "max-regression": { type: "string" },
    "max-rss-regression": { type: "string" },
    compare: { type: "string" },
    native: { type: "string" },
    installed: { type: "string" },
    size: { type: "string", default: "1000" },
    runs: { type: "string" },
    latency: { type: "string", default: "20" },
  },
});
const size = Number(values.size);
const runs = runCount(values.runs);
const latency = Number(values.latency);
assert.ok(Number.isSafeInteger(size) && size > 0, "Expected a positive --size");
assert.ok(Number.isSafeInteger(latency) && latency >= 0, "Expected non-negative --latency");

assert.ok(!values.pnpm || values.workspace, "--pnpm requires --workspace");
const npmEntry = path.resolve("bin/regpick.js");
assert.ok(
  [values.installed, values.native, values.compare].filter((v) => v !== undefined).length <= 1,
  "Choose one of --installed, --native or --compare",
);
const pair = values.installed === undefined ? undefined : installedPair(values.installed);
const native = pair?.rust ?? (values.native && path.resolve(values.native));
const baseline = native ? referenceBin() : values.compare && path.resolve(values.compare);
assert.ok(
  !values.compare || values.local,
  "Use --compare with --local for identical project snapshots",
);
const limits = new Map();
for (const [option, metric] of [
  ["max-regression", "ms"],
  ["max-rss-regression", "peakMiB"],
]) {
  if (values[option] === undefined) continue;
  const percent = Number(values[option]);
  assert.ok(
    values[option].trim() && Number.isFinite(percent) && percent >= 0,
    "Invalid --" + option,
  );
  assert.ok(baseline && runs >= 3, "Regression limits require a baseline and at least three runs");
  limits.set(metric, percent);
}
const rows = [];
const regressions = [];
const root = await mkdtemp(path.join(tmpdir(), "regpick-bench-"));
const empty = path.join(root, "empty");
const installed = path.join(root, "installed");
const content = (name) => `export const ${name} = "first";\n`;
const items = Array.from({ length: size }, (_, i) => {
  const name = "item" + i;
  return {
    name,
    registryDependencies: i % 5 ? ["item" + (i - 1)] : [],
    files: [{ path: name + ".ts", target: name + ".ts", content: content(name) }],
  };
});
const inline = JSON.stringify({ items });
const separate = JSON.stringify({
  items: items.map((item) => ({
    ...item,
    files: item.files.map(({ path, target }) => ({ path, target })),
  })),
});
const paths = new Set();
let requests = 0;
let active = 0;
let peakActive = 0;
const server = createServer((request, response) => {
  paths.add(request.url);
  requests++;
  peakActive = Math.max(peakActive, ++active);
  response.once("close", () => {
    active--;
  });
  response.setHeader("cache-control", "max-age=3600");
  const name = request.url.slice(1);
  const data =
    name === "inline.json"
      ? inline
      : name === "separate.json"
        ? separate
        : content(name.slice(0, -3));
  setTimeout(() => response.end(data), latency);
});

// An installed pair adds the launcher to the direct engine and published
// reference. Rotate the first process in each round on the very same fixture.
const entries = [{ name: "current", argv: native ? [native] : [process.execPath, npmEntry] }];
if (baseline) entries.push({ name: "baseline", argv: [process.execPath, baseline] });
if (pair) entries.push({ name: "launcher", argv: [process.execPath, pair.launcher] });

async function measure(
  label,
  cwd,
  args,
  expected,
  { verify, host = false, http = 0, cache = false } = {},
) {
  const variants = entries.map((entry) => ({ ...entry, samples: [] }));
  let planId;
  let reference;
  for (const { round, entry } of trials(variants, runs)) {
    const command = [...entry.argv];
    if (host && native && entry.name === "current")
      command.push("--regpick-npm-v1", pair?.root ?? process.cwd(), process.execPath);
    paths.clear();
    requests = 0;
    peakActive = 0;
    // Each fill gets an empty cache. Warm and offline trials reuse the
    // matching fill by implementation and round.
    const dir = path.join(root, "cache", entry.name, cache ? String(round) : "default");
    const { stdout, sample } = await timed(
      [...command, ...args, "--json"],
      { cwd, env: { REGPICK_CACHE_DIR: dir }, timeout: 180000 },
      expected === "updates_available" ? 1 : 0,
    );
    assert.equal(requests, http, label + ": HTTP request count");
    assert.equal(paths.size, http, label + ": distinct request paths");
    if (native && entry.name !== "baseline")
      assert.ok(peakActive <= 8, label + ": exceeded the native file request window");
    entry.samples.push({ ...sample, requests, peakRequests: peakActive });
    const output = JSON.parse(stdout);
    assert.equal(output.status, expected);
    if (expected === "version") {
      assert.ok(output.version);
      if (pair && entry.name !== "baseline") assert.equal(output.version, pair.version);
      if (native && entry.name === "baseline") assert.equal(output.version, "0.99.1");
      delete output.version;
    } else {
      assert.equal(output.componentCount ?? output.components.length, size);
      if (output.command === "validate") {
        assert.equal(output.fileCount, size);
        assert.deepEqual(output.issues, []);
      }
      if (output.command === "add" || output.command === "update") {
        assert.deepEqual(output.skipped, []);
        if (!verify) {
          const action = output.command === "add" ? "create" : "replace";
          for (const c of output.components) {
            assert.equal(c.files.details.length, 1);
            assert.equal(c.files.details[0].action, action);
          }
        }
      }
    }
    verify?.(output);
    if (expected === "updates_available" || Object.hasOwn(output, "planId")) {
      assert.match(output.planId, /^[0-9a-f]{64}$/, label);
      planId ??= output.planId;
      assert.equal(output.planId, planId, label + ": approval mismatch");
    }
    if (reference) assert.deepStrictEqual(output, reference, label);
    else reference = output;
  }
  const metrics = ({ samples }) => ({
    ...summarize(samples),
    requests: http,
    ...(!values.local && { peakRequests: Math.max(...samples.map((s) => s.peakRequests)) }),
  });
  const row = { label, runs, planId, ...metrics(variants[0]) };
  for (const variant of variants.slice(1)) row[variant.name] = metrics(variant);
  if (baseline) {
    for (const [metric, percent] of limits)
      if (row[metric] > row.baseline[metric] * (1 + percent / 100))
        regressions.push(
          label +
            " exceeded " +
            metric +
            " budget by comparison with baseline (allowed +" +
            percent +
            "%)",
        );
  }
  rows.push(row);
  if (!values.json)
    console.log(
      label.padEnd(30),
      row.ms,
      "ms",
      row.peakMiB,
      "MiB",
      row.requests,
      "requests/run",
      baseline ? "baseline " + row.baseline.ms + " ms, " + row.baseline.peakMiB + " MiB" : "",
      pair ? "launcher " + row.launcher.ms + " ms, " + row.launcher.peakMiB + " MiB" : "",
    );
}

try {
  await mkdir(empty);
  await mkdir(installed);
  await writeFile(path.join(empty, "registry.json"), inline);
  const components = {};
  for (const { name, files, registryDependencies } of items) {
    const file = files[0];
    await writeFile(path.join(installed, file.path), file.content);
    components[name] = {
      name,
      source: "registry.json",
      installedAt: "before",
      registryDependencies,
      files: [{ path: file.target, hash: createHash("sha256").update(file.content).digest("hex") }],
    };
  }
  const lock = JSON.stringify({ lockfileVersion: 5, components });
  const lockfile = path.join(installed, "regpick.lock.json");
  await writeFile(lockfile, lock);
  await writeFile(path.join(installed, "registry.json"), inline.replaceAll("first", "next"));
  if (!values.json)
    console.log(
      `Node ${process.version} on ${process.platform}, ${size} components, median of ${runs} runs${values.local ? ", local only" : `, ${latency} ms simulated HTTP latency`}`,
    );
  await measure("CLI startup", empty, ["--version"], "version");
  await measure("list (local)", empty, ["list", "registry.json"], "ok");
  await measure(
    "add --dry-run (local)",
    empty,
    ["add", "registry.json", "--all", "--dry-run"],
    "preview",
  );
  await measure("update --check (local)", installed, ["update", "--check"], "updates_available");
  await measure("doctor (local)", installed, ["doctor"], "ok");
  assert.equal(await readFile(lockfile, "utf8"), lock);
  for (const item of items) {
    const [file] = item.files;
    assert.equal(await readFile(path.join(installed, file.path), "utf8"), file.content);
  }
  await measure("validate (local)", empty, ["validate", "registry.json"], "ok");
  if (values.transitive) {
    // All but two components import item0 through item1. A reverse closure
    // per import is quadratic even though both the input and result are linear.
    const shared = items.map((item, i) =>
      i < 2
        ? item
        : {
            name: item.name,
            registryDependencies: ["item1"],
            files: [{ ...item.files[0], content: 'export {item0} from "./item0.js";\n' }],
          },
    );
    await writeFile(path.join(empty, "shared.json"), JSON.stringify({ items: shared }));
    await measure("validate (shared transitive imports)", empty, ["validate", "shared.json"], "ok");
    // A wide root reaches the full registry through direct dependencies.
    const wide = items.with(size - 1, {
      ...items.at(-1),
      registryDependencies: items.slice(0, -1).map((item) => item.name),
    });
    await writeFile(path.join(empty, "wide.json"), JSON.stringify({ items: wide }));
    await measure("validate (wide root)", empty, ["validate", "wide.json"], "ok");
  }
  if (values.workspace) await benchmarkWorkspace(root, size, measure, values.pnpm);
  if (!values.local) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port;
    await measure("validate (HTTP inline)", empty, ["validate", url + "/inline.json"], "ok", {
      http: 1,
    });
    await measure("validate (HTTP split)", empty, ["validate", url + "/separate.json"], "ok", {
      http: size + 1,
    });
    await measure("cache fill", empty, ["validate", url + "/separate.json", "--cache"], "ok", {
      http: size + 1,
      cache: true,
    });
    await measure(
      "validate (warm cache)",
      empty,
      ["validate", url + "/separate.json", "--cache"],
      "ok",
      { cache: true },
    );
    await measure(
      "validate (offline)",
      empty,
      ["validate", url + "/separate.json", "--offline"],
      "ok",
      { cache: true },
    );
  }
  if (values.json)
    console.log(
      JSON.stringify({
        implementation: native ? "rust" : "npm launcher",
        installedVersion: pair?.version,
        baseline: native ? "regpick@0.99.1" : values.compare,
        memory: "largest process peak RSS (MiB)",
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        workspace: values.pnpm ? "pnpm" : values.workspace ? "nested" : "none",
        latencyMs: values.local ? null : latency,
        limits: Object.fromEntries(limits),
        size,
        runs,
        rows,
        regressions,
      }),
    );
  if (regressions.length) {
    console.error(regressions.join("\n"));
    process.exitCode = 1;
  }
} finally {
  server.close();
  server.closeAllConnections();
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
