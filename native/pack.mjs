import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { executable } from "../verification/drivers.ts";
import { filename, pkg, target, platformPackage } from "./distribution.mjs";
import { notices } from "./notices.mjs";

const { values } = parseArgs({ options: { test: { type: "boolean" }, out: { type: "string" } } });
const host = (await execa("rustc", ["-vV"])).stdout.match(/^host: (\S+)$/m)?.[1];
assert.equal(
  host,
  target.triple,
  "Package on the target OS and CPU with its native Node and Rust.",
);
const binary = await executable("regpick", "build", "--release", "--bin", "regpick");
const cargo = await execa("cargo", [
  "metadata",
  "--format-version",
  "1",
  "--filter-platform",
  host,
  "--locked",
  "--offline",
]);
const { packages, target_directory: build } = JSON.parse(cargo.stdout);
const temp = await mkdtemp(join(tmpdir(), "regpick-native-"));

async function save(file, content) {
  try {
    await writeFile(file, content, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST" || !content.equals(await readFile(file))) throw error;
  }
}

async function archive(cwd, name, required) {
  const { stdout } = await execa(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
    { cwd },
  );
  const [packed] = JSON.parse(stdout);
  assert.equal(packed.filename, filename(name, pkg.version));
  for (const file of required) {
    assert.ok(
      packed.files.some((f) => f.path === file),
      "Missing " + file,
    );
  }
  assert.ok(!packed.files.some((f) => f.path.includes("node_modules/")));
  const bytes = await readFile(join(temp, packed.filename));
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { name: packed.filename, bytes, digest };
}

async function pack() {
  const stage = join(temp, "platform");
  await platformPackage(stage, binary);
  await cp("LICENSE", join(stage, "LICENSE"));
  const shadcn = await readFile("native/assets/shadcn/LICENSE.md", "utf8");
  await writeFile(
    join(stage, "THIRD_PARTY_NOTICES.txt"),
    shadcn + "\n\n" + (await notices(packages)),
  );
  const platform = await archive(stage, target.name, [
    "bin/" + target.bin,
    "LICENSE",
    "THIRD_PARTY_NOTICES.txt",
  ]);
  const npm = join(temp, "regpick");
  await mkdir(npm);
  for (const entry of [...pkg.files, "README.md", "LICENSE"]) {
    await cp(entry, join(npm, entry), { recursive: true });
  }
  await writeFile(join(npm, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const root = await archive(npm, pkg.name, [
    "LICENSE",
    "README.md",
    "bin/regpick.js",
    "dist/index.mjs",
    "dist/config.mjs",
    "dist/write.mjs",
    "dist/nativeHost.mjs",
  ]);
  const id = createHash("sha256")
    .update(root.digest + platform.digest)
    .digest("hex")
    .slice(0, 16);
  const dir = values.out ? resolve(values.out) : join(build, "native", host, id);
  await mkdir(dir, { recursive: true });
  for (const { name, bytes, digest } of [platform, root]) {
    const file = join(dir, name);
    await save(file, bytes);
    await save(file + ".sha256", Buffer.from(digest + "  " + name + "\n"));
    console.log("Created " + file + "\nSHA-256 " + digest);
  }
  return join(dir, root.name);
}

const file = await pack().finally(() => rm(temp, { force: true, recursive: true, maxRetries: 3 }));
if (values.test) {
  const tests = ["scripts/test-package.mjs", "--archive", file, "--native-types"];
  if (process.platform === "linux" && process.arch === "x64") tests.push("--examples");
  await execa(process.execPath, tests, { stdio: "inherit" });
}
