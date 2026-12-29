// Local checks only. The release suite tests the same pair of tarballs
// through npm and the guide examples. Nothing here publishes or tags.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { filename, publicPackage } from "../native/manifest.mjs";
import { inspect } from "../.github/release/artifacts.mjs";
import { currentTarget } from "../src/platform.ts";
import { executable } from "../verification/drivers.ts";

const { values } = parseArgs({ options: { release: { type: "boolean" } } });
const full = values.release;
const run = execa({ stdio: "inherit", verbose: "short" });
const cargo = (...args) => run("cargo", args);
const node = (...args) => run(process.execPath, args);
const npm = (...args) => run("npm", ["run", ...args]);

await cargo("fmt", "--all", "--check");
await cargo("clippy", "--workspace", "--locked", "--all-targets", "--", "-D", "warnings");
const tree = await execa("cargo", [
  "tree",
  "-p",
  "regpick-core",
  "--locked",
  "--edges",
  "normal",
  "--prefix",
  "none",
]);
assert.doesNotMatch(tree.stdout, /^(regpick-cli|cliclack|ctrlc) /m);
await npm("build");
if (full) {
  await npm("test:reference");
  await run("cargo", ["doc", "--workspace", "--locked", "--no-deps"], {
    env: { RUSTDOCFLAGS: "-D warnings" },
  });
  await cargo("test", "--locked", "-p", "regpick-core");
  await run("cargo", ["test", "--workspace", "--locked"], {
    env: { REGPICK_TEST_NPM_RECOVERY: "1" },
  });
} else {
  await cargo("test", "--locked", "--workspace", "--exclude", "regpick-cli");
}
await node("--test", ".github/release/check-archive.mjs", ".github/release/check-promote.mjs");
await run(
  "npm",
  ["test", "--", "--maxWorkers=2", ...(full ? [] : ["--exclude", "src/__tests__/e2e/**"])],
  { env: { SKIP_BUILD: "1" } },
);
await node("bin/regpick.js", "demo");

if (full) {
  await run("verus", [
    "--no-cheating",
    "--edition=2024",
    "--crate-type=lib",
    "native/policy/src/lib.rs",
  ]);
  const binary = await executable("regpick", "build", "--bin", "regpick");
  const env = { REGPICK_NATIVE_BIN: binary };
  await run("python3", ["native/tests/terminal.py", "-v"], { env });
  for (const suite of ["parity", "sdk"])
    await run(process.execPath, ["--test", "native/tests/" + suite + ".mjs"], { env });
  await npm("verify:formal");
  await node("examples/ci/demo.mjs");
  await node("scripts/test-preview-types.mjs");
  await node("examples/pilot/check.mjs");
  await installedPackages();
}
console.log(
  full
    ? "Release checks passed on this host. Check the CI matrix separately."
    : "Local checks passed.",
);

async function installedPackages() {
  const temp = await mkdtemp(join(tmpdir(), "regpick-check-"));
  try {
    const dir = join(temp, "archives");
    await node("native/pack.mjs", "--out", dir);
    const pkg = publicPackage();
    for (const target of [currentTarget(), undefined]) inspect(dir, pkg, target);
    const file = join(dir, filename(pkg.name, pkg.version));
    const reference = join(temp, "reference");
    await run("npm", [
      "install",
      "--prefix",
      reference,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "shadcn@4.24.1",
      "typescript@7.0.2",
    ]);
    const shadcn = join(reference, "node_modules", "shadcn");
    await run("npm", ["run", "verify:formal", "--", "overlay", "program-coverage"], {
      env: { REGPICK_TEST_TYPESCRIPT_7: join(reference, "node_modules", "typescript") },
    });
    await npm(
      "test:package",
      "--",
      "--archive",
      file,
      "npm",
      "pnpm",
      "yarn",
      "bun",
      "--compatibility",
      "--native-types",
      "--examples",
      "--shadcn",
      shadcn,
    );
    await npm("docs:build");
    await run("npm", ["run", "test:demo", "--prefix", "website", "--", "--archive", file, shadcn]);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
