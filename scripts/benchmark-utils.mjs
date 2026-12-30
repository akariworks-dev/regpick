// Shared by the manual performance runs. Keep validation outside the timed interval.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { currentTarget, sha256 } from "../src/platform.ts";
import { referenceBin } from "../verification/legacy/cli.ts";

export function runCount(value = "5") {
  const count = Number(value);
  assert.ok(Number.isSafeInteger(count) && count > 0, "Expected a positive --runs");
  return count;
}

export function nativeOptions() {
  const { values, positionals } = parseArgs({
    options: { runs: { type: "string" }, installed: { type: "string" } },
    allowPositionals: true,
  });
  assert.ok(
    positionals.length <= 1 && !(positionals.length && values.installed !== undefined),
    "Choose a native executable or --installed",
  );
  const pair = values.installed === undefined ? undefined : installedPair(values.installed);
  const rust = pair?.rust ?? resolve(positionals[0] ?? "target/release/regpick");
  const legacy = referenceBin();
  const commands = { native: [rust], baseline: [process.execPath, legacy] };
  if (pair) commands.launcher = [process.execPath, pair.launcher];
  return { rust, legacy, commands, runs: runCount(values.runs) };
}

// Resolve the dependency from the consumer, including a nested npm install.
// Never accidentally compare an installed launcher to a checkout's debug build.
export function installedPair(directory) {
  const root = resolve(directory);
  const manifest = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(pkg.name, "regpick");
  const target = currentTarget();
  const file = createRequire(manifest).resolve(target.name + "/package.json");
  const binary = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(binary.name, target.name);
  assert.equal(binary.version, pkg.version);
  const rust = join(dirname(file), "bin", target.bin);
  assert.equal(sha256(rust, target), binary.sha256);
  return { root, rust, launcher: join(root, pkg.bin.regpick), version: pkg.version };
}

// Cycle the first participant so that no command always gets a cold fixture.
export function* trials(entries, runs) {
  for (let round = 0; round < runs; round++) {
    for (let i = 0; i < entries.length; i++) {
      yield { round, entry: entries[(round + i) % entries.length] };
    }
  }
}

export async function compareCommands({ commands, runs }, run) {
  const entries = Object.keys(commands);
  const samples = Object.fromEntries(entries.map((name) => [name, []]));
  for (const { entry } of trials(entries, runs)) {
    samples[entry].push(await run(commands[entry], entry));
  }
  const metrics = { ...summarize(samples.native), baseline: summarize(samples.baseline) };
  if (samples.launcher) metrics.launcher = summarize(samples.launcher);
  return metrics;
}

export function median(values) {
  assert.ok(values.length && values.every(Number.isFinite));
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return +((sorted[mid] + sorted[sorted.length - 1 - mid]) / 2).toFixed(3);
}

export function summarize(samples) {
  return {
    ms: median(samples.map((s) => s.ms)),
    peakMiB: median(samples.map((s) => s.peakMiB)),
    samples,
  };
}

// GNU time reports the largest process peak in KiB on Linux. Simultaneous
// memory use across a launcher, engine and JS host is a separate measurement.
export async function timed(command, options, expectedExit = 0) {
  const timer = process.env.REGPICK_TIME_BIN ?? "/usr/bin/time";
  const args = ["-q", "-f", "REGPICK_MAX_RSS=%M", ...command];
  const start = performance.now();
  const result = await execa(timer, args, { ...options, reject: false });
  const ms = performance.now() - start;
  assert.equal(
    result.exitCode,
    expectedExit,
    [result.shortMessage, result.stderr, result.stdout].filter(Boolean).join("\n").slice(0, 2400),
  );
  const peak = Number(result.stderr.match(/^REGPICK_MAX_RSS=(\d+)$/m)?.[1]);
  assert.ok(peak > 0, "Missing GNU time peak RSS");
  return { stdout: result.stdout, sample: { ms, peakMiB: peak / 1024 } };
}
