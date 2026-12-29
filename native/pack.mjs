import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { inc } from "semver";
import { executable } from "../verification/drivers.ts";
import { dependencies, filename, pkg as source, target, platformPackage } from "./distribution.mjs";
import { notices } from "./notices.mjs";

const { values } = parseArgs({
  options: {
    test: { type: "boolean" },
    out: { type: "string" },
    only: { type: "string" },
    preview: { type: "string" },
  },
});
if (values.only) {
  assert.ok(
    ["root", "platform"].includes(values.only) && values.out && !values.test && !values.preview,
    "Use --only root or --only platform with --out for split CI builds.",
  );
}
const pkg = { ...source };
delete process.env.REGPICK_PREVIEW_VERSION;
if (values.preview) {
  assert.match(values.preview, /^[a-f0-9]{40}$/);
  pkg.version = inc(pkg.version, "minor") + "-preview.g" + values.preview.slice(0, 12);
  pkg.optionalDependencies = dependencies(pkg.version);
  pkg.gitHead = values.preview;
  pkg.private = true;
  process.env.REGPICK_PREVIEW_VERSION = pkg.version;
}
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

async function platformArchive() {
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
  const stage = join(temp, "platform");
  await platformPackage(stage, binary, { manifest: pkg });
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
  return { platform, build };
}

async function rootArchive() {
  const npm = join(temp, "regpick");
  await mkdir(npm);
  for (const entry of [...pkg.files, "README.md", "LICENSE"]) {
    await cp(entry, join(npm, entry), { recursive: true });
  }
  await writeFile(join(npm, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  // npm records POSIX permission bits in the tarball. Avoid propagating a
  // builder's umask into consumer files, including dependency notices.
  for (const entry of await readdir(npm, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), "Unexpected package link " + entry.name);
    const file = join(entry.parentPath, entry.name);
    if (process.platform !== "win32")
      await chmod(file, file === join(npm, pkg.bin.regpick) ? 0o755 : 0o644);
  }
  return archive(npm, pkg.name, [
    "LICENSE",
    "README.md",
    "bin/regpick.js",
    "dist/index.mjs",
    "dist/config.mjs",
    "dist/write.mjs",
    "dist/nativeHost.mjs",
  ]);
}

async function pack() {
  const items = [];
  let dir = values.out && resolve(values.out);
  if (values.only !== "root") {
    const { platform, build } = await platformArchive();
    items.push(platform);
    dir ??= join(build, "native", target.triple);
  }
  if (values.only !== "platform") items.push(await rootArchive());
  if (!values.out) {
    const id = createHash("sha256")
      .update(items.map((item) => item.digest).join(""))
      .digest("hex")
      .slice(0, 16);
    dir = join(dir, id);
  }
  await mkdir(dir, { recursive: true });
  for (const { name, bytes, digest } of items) {
    const file = join(dir, name);
    await save(file, bytes);
    await save(file + ".sha256", Buffer.from(digest + "  " + name + "\n"));
    console.log("Created " + file + "\nSHA-256 " + digest);
  }
  return join(dir, filename(pkg.name, pkg.version));
}

const file = await pack().finally(() => rm(temp, { force: true, recursive: true, maxRetries: 3 }));
if (values.test) {
  const tests = ["scripts/test-package.mjs", "--archive", file, "--native-types"];
  if (process.platform === "linux" && process.arch === "x64") tests.push("--examples");
  await execa(process.execPath, tests, { stdio: "inherit" });
}
