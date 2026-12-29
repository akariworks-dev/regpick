import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { test } from "vitest";
import { rootArchive, save } from "../native/archives.mjs";
import { pkg, previewPackage, target } from "../native/distribution.mjs";

test("private snapshots request only the shipped engine and leave the public matrix intact", () => {
  const commit = "1234567890abcdef1234567890abcdef12345678";
  const preview = previewPackage(commit);
  assert.equal(preview.private, true);
  assert.equal(preview.gitHead, commit);
  assert.ok(preview.version.endsWith(`-preview.${target.os}-${target.cpu}.g1234567890ab`));
  assert.throws(() => previewPackage(commit.slice(0, 12)));
  assert.deepEqual(preview.optionalDependencies, { [target.name]: preview.version });
  assert.equal(Object.keys(pkg.optionalDependencies).length, 5);
  assert.equal(pkg.optionalDependencies[target.name], pkg.version);
  assert.equal(pkg.private, undefined);
});

test.skipIf(process.platform === "win32")(
  "packing the same revision ignores the permissions npm used for bundled notices",
  async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "regpick pack "));
    onTestFinished(() => rm(cwd, { force: true, recursive: true, maxRetries: 3 }));
    const run = execa({
      cwd,
      extendEnv: false,
      env: { PATH: process.env.PATH, HOME: cwd, npm_config_update_notifier: "false" },
    });
    const preview = () => run(process.execPath, [resolve("scripts/pack-preview.mjs")]);
    const notice = join(cwd, "dist/licenses/example/LICENSE");
    const pkg = {
      name: "regpick",
      version: "0.1.0",
      bin: { regpick: "bin/regpick.js" },
      exports: {
        ".": { default: "./dist/config.mjs" },
        "./write": { default: "./dist/write.mjs" },
      },
      files: ["dist", "bin"],
      private: true,
    };
    await mkdir(join(cwd, "dist/licenses/example"), { recursive: true });
    await mkdir(join(cwd, "bin"));
    await writeFile(join(cwd, "package.json"), JSON.stringify(pkg));
    await writeFile(join(cwd, "bin/regpick.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    await writeFile(join(cwd, "README.md"), "Preview\n");
    await writeFile(join(cwd, "LICENSE"), "Test\n");
    for (const name of ["config", "index", "write", "nativeHost", "typecheck7"]) {
      await writeFile(join(cwd, "dist", name + ".mjs"), "export {};\n");
    }
    await run("git", ["init", "-q"]);
    await run("git", ["add", "package.json", "bin", "README.md"]);
    await run("git", [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    ]);

    // Uncommitted files must prevent a snapshot of HEAD.
    await assert.rejects(preview(), /Commit the sources/);
    const pack = async () => {
      const temp = await mkdtemp(join(cwd, "builder-"));
      const item = await rootArchive(temp, cwd, pkg);
      await save(join(cwd, item.name), item.bytes);
      return item.digest;
    };
    await writeFile(notice, "Example\n");
    await chmod(notice, 0o600);
    const first = await pack();
    assert.equal((await stat(notice)).mode & 0o777, 0o600);
    await chmod(notice, 0o644);
    // The packer refuses to overwrite a different archive for this commit.
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(await pack(), first);
    assert.equal((await stat(notice)).mode & 0o777, 0o644);
    assert.deepEqual(JSON.parse(await readFile(join(cwd, "package.json"), "utf8")), pkg);
    await writeFile(notice, "Changed notice\n");
    await assert.rejects(pack(), /EEXIST/);
    await writeFile(join(cwd, "dist/retired.mjs"), "export const unused = true;\n");
    await assert.rejects(pack(), /Unreferenced files in dist: retired\.mjs/);
  },
  30000,
);
