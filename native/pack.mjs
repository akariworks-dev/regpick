// Local, host-specific installation rehearsal. Keep this archive out of
// the npm release pipeline. No install hooks or network downloads at runtime.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { notices } from "./notices.mjs";

const { values } = parseArgs({ options: { test: { type: "boolean" } } });
const host = (await execa("rustc", ["-vV"])).stdout.match(/^host: (\S+)$/m)?.[1];
assert.ok(host, "Could not determine the Rust host.");
const cargo = await execa("cargo", [
  "metadata",
  "--format-version",
  "1",
  "--filter-platform",
  host,
  "--locked",
  "--offline",
]);
const { packages, target_directory: target } = JSON.parse(cargo.stdout);
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const binary = process.platform === "win32" ? "regpick.exe" : "regpick";
const executable = join(target, "release", binary);
assert.equal((await execa(executable, ["--version"])).stdout, pkg.version);
const temp = await mkdtemp(join(tmpdir(), "regpick-native-"));

async function save(file, content) {
  try {
    await writeFile(file, content, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST" || !content.equals(await readFile(file))) throw error;
  }
}

async function pack() {
  const stage = join(temp, "package");
  const bin = "bin/" + binary;
  await mkdir(join(stage, "bin"), { recursive: true });
  for (const entry of pkg.files) {
    if (entry !== "bin") await cp(entry, join(stage, entry), { recursive: true });
  }
  await cp("native/README.md", join(stage, "README.md"));
  await cp("native/PERFORMANCE.md", join(stage, "PERFORMANCE.md"));
  await cp("native/launcher.mjs", join(stage, "bin/regpick.js"));
  await cp(executable, join(stage, bin));
  await chmod(join(stage, bin), 0o755);
  await writeFile(join(stage, "dist/licenses/regpick-native.txt"), await notices(packages));
  const snapshot = {
    ...pkg,
    private: true,
    regpickNative: 1,
    files: [...pkg.files, "PERFORMANCE.md"],
    os: [process.platform],
    cpu: [process.arch],
    bin: { regpick: bin },
  };
  delete snapshot.scripts;
  delete snapshot.overrides;
  delete snapshot.devDependencies;
  await writeFile(join(stage, "package.json"), JSON.stringify(snapshot, null, 2) + "\n");
  const { stdout } = await execa(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
    { cwd: stage },
  );
  const [packed] = JSON.parse(stdout);
  assert.equal(packed.filename, "regpick-" + pkg.version + ".tgz");
  for (const name of [
    bin,
    "bin/regpick.js",
    "PERFORMANCE.md",
    "dist/nativeHost.mjs",
    "dist/licenses/regpick-native.txt",
  ]) {
    assert.ok(
      packed.files.some((f) => f.path === name),
      "Missing " + name,
    );
  }
  const bytes = await readFile(join(temp, packed.filename));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const dir = join(target, "native", host, digest.slice(0, 16));
  await mkdir(dir, { recursive: true });
  const file = join(dir, packed.filename);
  await save(file, bytes);
  await save(file + ".sha256", Buffer.from(digest + "  " + packed.filename + "\n"));
  console.log("Created " + file + "\nSHA-256 " + digest);
  return file;
}

const archive = await pack().finally(() =>
  rm(temp, { force: true, recursive: true, maxRetries: 3 }),
);
if (values.test) {
  const tests = ["scripts/test-package.mjs", "--archive", archive, "--native-types"];
  if (process.platform === "linux") tests.push("--examples");
  await execa(process.execPath, tests, {
    stdio: "inherit",
  });
}
