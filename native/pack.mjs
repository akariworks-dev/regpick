import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { inc } from "semver";
import { executable } from "../verification/drivers.ts";
import { dependencies, filename, pkg as source, target, platformPackage } from "./distribution.mjs";
import { save, archive, rootArchive } from "./archives.mjs";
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
  const platform = await archive(temp, stage, target.name, pkg.version, "bin/" + target.bin, [
    "bin/" + target.bin,
    "LICENSE",
    "THIRD_PARTY_NOTICES.txt",
  ]);
  return { platform, build };
}

async function pack() {
  const items = [];
  let dir = values.out && resolve(values.out);
  if (values.only !== "root") {
    const { platform, build } = await platformArchive();
    items.push(platform);
    dir ??= join(build, "native", target.triple);
  }
  if (values.only !== "platform") items.push(await rootArchive(temp, process.cwd(), pkg));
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
