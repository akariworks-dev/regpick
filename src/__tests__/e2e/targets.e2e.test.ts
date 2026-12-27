import {
  chmod,
  link,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/domain/models/state.js";
import { beforeEach, describe, expect, it } from "vitest";
import { useProject } from "../helpers/project.js";
import { retarget } from "../helpers/retarget.js";

describe("installation targets", () => {
  const project = useProject();
  const { command, cli, manifest, file } = project;
  let other: string;
  const install = async (...targets: string[]) => {
    const files = targets.map((target, i) => ({
      path: "file-" + i + ".ts",
      target,
      content: "generated",
    }));
    await manifest({ name: "button", files });
    return command("add", "registry.json", "button", "--yes", "--overwrite");
  };
  const unchanged = async () => {
    const names = await project.files();
    for (const name of ["regpick.lock.json", ".regpick-journal.json", "first.ts"])
      expect(names).not.toContain(name);
  };
  beforeEach(async () => {
    other = path.join(project.root, "other");
    await mkdir(other);
  });

  it("checks missing parents below a linked directory before committing any file", async () => {
    await symlink(other, file("linked"), "junction");
    await expect(install("first.ts", "linked/new/src/button.ts")).rejects.toThrow(
      /outside project/,
    );
    await unchanged();
    expect(await readdir(other)).toEqual([]);
  });

  it("honors the explicit option to write outside the project", async () => {
    await writeFile(file("regpick.config.json"), '{"install":{"allowOutsideProject":true}}');
    await install("../other/new/button.ts");
    expect(await readFile(path.join(other, "new/button.ts"), "utf8")).toBe("generated");
  });

  it("checks external access once needed without loading registry plugins", async () => {
    const settings = file("regpick.config.json");
    await writeFile(settings, '{"install":{"allowOutsideProject":true}}');
    await install("../other/button.ts");
    await writeFile(
      settings,
      '{"install":{"allowOutsideProject":true},"plugins":["./missing.mjs"]}',
    );
    expect((await cli("status")).stdout).toContain("clean");
    await command("doctor");
    await writeFile(settings, "{}");
    await expect(command("status")).rejects.toThrow(/outside project/);
    await expect(command("doctor")).rejects.toThrow(/outside project/);
  }, 15000);

  it("allows linked directories inside a project but detects duplicate resolved destinations", async () => {
    const ui = file("ui");
    await mkdir(ui);
    await symlink(ui, file("linked"), "junction");
    await expect(install("ui/button.ts", "linked/button.ts")).rejects.toThrow(/same path/);
    await unchanged();
    expect(await readdir(ui)).toEqual([]);
    await install("linked/button.ts");
    expect(await readFile(path.join(ui, "button.ts"), "utf8")).toBe("generated");
  });

  it("replaces a hard-linked file without changing the other copy", async () => {
    const original = path.join(other, "original.ts");
    await writeFile(original, "original");
    await chmod(original, 0o775);
    const mode = (await stat(original)).mode & 0o777;
    await link(original, file("button.ts"));
    await install("button.ts");
    expect(await readFile(original, "utf8")).toBe("original");
    expect((await stat(file("button.ts"))).mode & 0o777).toBe(mode);
    expect(await readFile(file("button.ts"), "utf8")).toBe("generated");
  });

  it("finds planned modules through another in-project name of the directory", async () => {
    await mkdir(file("ui"));
    await symlink(file("ui"), file("linked"), "junction");
    const source = "export { size } from './linked/nested/'";
    await manifest({
      name: "button",
      files: [
        { path: "button.ts", target: "button.ts", content: source },
        { path: "size.ts", target: "ui/nested/index.ts", content: "export const size = 40" },
      ],
    });
    await command("add", "registry.json", "button", "--yes");
    expect(await project.read("linked/nested/index.ts")).toBe("export const size = 40");

    await rm(file("linked"));
    await mkdir(file("empty"));
    await symlink(file("empty"), file("linked"), "junction");
    await expect(command("add", "registry.json", "button", "--yes", "--overwrite")).rejects.toThrow(
      /Missing local import/,
    );
    expect(await readdir(file("empty"))).toEqual([]);
  });

  it("protects repository metadata even through a linked directory", async () => {
    const metadata = file(".git");
    await mkdir(metadata);
    await writeFile(path.join(metadata, "keep"), "local");
    await symlink(metadata, file("linked"), "junction");
    for (const name of [".git/keep", "linked/keep", "nested/.GIT/new"]) {
      await expect(install("first.ts", name)).rejects.toThrow(/Protected Git metadata/);
      await unchanged();
    }
    expect(await readFile(path.join(metadata, "keep"), "utf8")).toBe("local");
    await install(".github/example.ts");
    expect(await readFile(file(".github/example.ts"), "utf8")).toBe("generated");
  }, 15000);

  it.each(["regpick.lock.json", ".regpick-journal.json", ".regpick-journal.json/child"])(
    "protects %s from registry writes",
    async (name) => {
      await expect(install("first.ts", name)).rejects.toThrow(/state files/);
      await unchanged();
    },
  );

  it("checks a late directory collision across batches even after visiting siblings", async () => {
    const siblings = Array.from({ length: 10 }, (_, i) => `ui/icons/icon-${i}.ts`);
    await expect(install(...siblings, "ui/forms/nested/input.ts", "ui/forms")).rejects.toThrow(
      /also required as a directory/,
    );
    await unchanged();
    expect(await project.files()).not.toContain("ui");
  });

  it("rechecks a changed directory alias on the next operation", async () => {
    await mkdir(file("ui"));
    const alias = file("linked");
    await symlink(file("ui"), alias, "junction");
    await install("linked/button.ts");
    const lock = await readFile(file("regpick.lock.json"), "utf8");
    await rm(alias);
    await symlink(other, alias, "junction");
    await expect(install("linked/button.ts")).rejects.toThrow(/outside project/);
    expect(await readdir(other)).toEqual([]);
    expect(await readFile(file("regpick.lock.json"), "utf8")).toBe(lock);
  });

  it.each(["first", "sync"] as const)(
    "stops before publishing to a directory link retargeted at %s",
    async (point) => {
      await mkdir(file("original"));
      await mkdir(file("other"));
      await symlink(file("original"), file("linked"), "junction");
      await project.write("original/target.ts", "original contents");
      await project.write("other/target.ts", "other contents");
      await manifest({
        name: "button",
        files: ["first.ts", "linked/target.ts"].map((target) => ({
          path: target,
          target,
          content: "proposal",
        })),
      });
      await project.write("redirect.mjs", retarget(project.cwd, point));
      const result = await execa(
        process.execPath,
        [
          "--import",
          "./redirect.mjs",
          path.resolve("bin/regpick.js"),
          "add",
          "registry.json",
          "button",
          "--yes",
          "--overwrite",
          "--offline",
        ],
        { cwd: project.cwd, reject: false },
      );
      expect(result.exitCode, result.stderr).toBe(1);
      expect(await project.read("linked/target.ts")).toBe("other contents");
      expect(await project.read("original/target.ts")).toBe("original contents");
      expect(await readdir(file("original"))).toEqual(["target.ts"]);
      expect(await project.files()).not.toContain(LOCKFILE_NAME);
      expect(JSON.parse(await project.read(JOURNAL_NAME)).lastCompletedStep).toBe("write_journal");
      await command("init", "--yes");
      await unchanged();
      expect(await project.read("original/target.ts")).toBe("original contents");
      expect(await project.read("other/target.ts")).toBe("other contents");
    },
    15000,
  );

  it("rejects a file that a later target would need as its parent directory", async () => {
    await expect(install("first.ts", "ui", "ui/child/button.ts")).rejects.toThrow(
      /also required as a directory/,
    );
    await unchanged();
  });

  it("reserves missing files across additions until their owner is removed", async () => {
    await install("ui");
    await rm(file("ui"));
    const before = await project.read("regpick.lock.json");
    await manifest({
      name: "card",
      files: [{ path: "card.ts", target: "ui/card.ts", content: "card" }],
    });
    const add = ["add", "registry.json", "card"];
    for (const flag of ["--diff", "--yes"]) {
      await expect(command(...add, flag)).rejects.toThrow(/also required as a directory/);
      expect(await project.read("regpick.lock.json")).toBe(before);
      expect(await project.files()).toEqual(["registry.json", "regpick.lock.json"]);
    }
    await command("remove", "button", "--yes");
    await command(...add, "--yes");
    expect(await project.read("ui/card.ts")).toBe("card");
    await command("doctor");
  });
});
