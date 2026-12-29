import { beforeEach, expect, it } from "vitest";
import { readResult } from "../helpers/jsonResult.js";
import { LOCKFILE_NAME } from "@/__tests__/helpers/state.js";

import { useProject } from "../helpers/project.js";
const project = useProject();
const { read, write, manifest, cli: run, command } = project;
const item = (name: string, registryDependencies: string[] = [], dependencies: string[] = []) => ({
  name,
  registryDependencies,
  dependencies,
  files: [{ path: name + ".ts", target: name + ".ts", content: "from " + name }],
});
const preview = async (...names: string[]) =>
  readResult((await run("add", "registry.json", ...names, "--dry-run", "--json")).stdout);
const add = (...names: string[]) => command("add", "registry.json", ...names, "--yes");
const doctor = async () => readResult((await run("doctor", "--json")).stdout);
const lock = async () => (await project.lock()).components;
beforeEach(async () => {
  await write("regpick.config.json", {
    install: { overwritePolicy: "skip", packageManager: "not-installed" },
  });
});

it("drops orphaned files and package-only dependencies when skipping every file of a root", async () => {
  await manifest(item("toolbar", ["button"]), item("button", ["helper"]), {
    name: "helper",
    dependencies: ["unused"],
    files: [],
  });
  await write("toolbar.ts", "custom");
  const files = await project.files();
  expect(await preview("toolbar")).toMatchObject({
    components: [],
    skipped: ["toolbar.ts"],
    reason: "no_selection",
    packages: { dependencies: [] },
  });
  await add("toolbar");
  expect(await project.files()).toEqual(files);
  expect(await read("toolbar.ts")).toBe("custom");
});

it("keeps explicitly selected and shared dependencies of the remaining components", async () => {
  await manifest(
    item("toolbar", ["button", "exclusive", "theme"]),
    item("button", ["helper"]),
    item("helper"),
    item("exclusive", [], ["unused"]),
    item("theme"),
    item("dialog", ["theme"]),
  );
  await write("toolbar.ts", "custom");
  const names = ["toolbar", "button", "dialog"];
  const plan = await preview(...names);
  expect(plan.components.map((c: { name: string }) => c.name).sort()).toEqual([
    "button",
    "dialog",
    "helper",
    "theme",
  ]);
  expect(plan.packages.dependencies).toEqual([]);
  await add(...names);
  expect(Object.keys(await lock()).sort()).toEqual(["button", "dialog", "helper", "theme"]);
  expect(await project.files()).not.toContain("exclusive.ts");
  expect((await doctor()).issues).toEqual([]);
});

it("rejects a dependent whose only registry dependency was skipped and never installed", async () => {
  await manifest(item("toolbar", ["button"]), item("button"));
  await write("button.ts", "custom");
  const files = await project.files();
  const result = await project.attempt("add", "registry.json", "toolbar", "--dry-run", "--json");
  expect(result.exitCode).toBe(1);
  expect(readResult(result.stdout)).toMatchObject({
    status: "error",
    error: { code: "ValidationError", message: expect.stringMatching(/skipped.*button/i) },
  });
  await expect(add("toolbar")).rejects.toThrow(/skipped.*button/i);
  const review = await run("add", "registry.json", "toolbar", "--overwrite", "--diff", "--json");
  expect(readResult(review.stdout).components[0].files.details[0].diff).toContain("-custom");
  expect(await project.files()).toEqual(files);
  expect(await read("button.ts")).toBe("custom");
});

it("does not satisfy a skipped dependency with a different registry's installation", async () => {
  const button = item("button");
  button.files[0].target = "other.ts";
  await write("other.json", { items: [button] });
  await command("add", "other.json", "button", "--yes");
  await manifest(item("toolbar", ["button"]), item("button"));
  await write("button.ts", "custom");
  const before = await read(LOCKFILE_NAME);
  await expect(add("toolbar")).rejects.toThrow(/skipped.*button/i);
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await project.files()).not.toContain("toolbar.ts");
});

it("retains a skipped installed dependency without following new upstream requirements", async () => {
  await manifest(item("button", [], ["react@18"]));
  await write("package.json", { dependencies: { react: "18" } });
  await add("button");
  const before = await lock();
  await write("button.ts", "custom");
  const button = item("button", ["unused"], ["react@19"]);
  await manifest(button, item("unused"), item("toolbar", ["button"], ["react@18"]));
  expect(await preview("toolbar")).toMatchObject({
    components: [{ name: "toolbar" }],
    skipped: ["button.ts"],
  });
  await add("toolbar");
  expect((await lock()).button).toEqual(before.button);
  expect(await read("button.ts")).toBe("custom");
  expect(await project.files()).not.toContain("unused.ts");
  expect((await doctor()).issues).toEqual([]);
  await manifest(button, item("unused"), item("dialog", ["button"], ["react@19"]));
  await expect(add("dialog")).rejects.toThrow(/button: 18/);
  expect(await project.files()).not.toContain("dialog.ts");
}, 15000);
