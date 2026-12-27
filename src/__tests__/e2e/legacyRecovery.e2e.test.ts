import { mkdir, readFile, symlink, unlink } from "node:fs/promises";
import { execa } from "execa";
import path from "node:path";
import { expect, it } from "vitest";
import { openProject } from "@/config.js";
import { openWriter } from "@/write.js";
import { computeHash } from "@/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK } from "@/domain/models/state.js";
import { readResult } from "../helpers/jsonResult.js";
import { interruptAfter } from "../helpers/interrupt.js";
import { useProject } from "../helpers/project.js";

const workspace = useProject();
const { write, read, file, lock, attempt, command } = workspace;
const component = (name: string, ...paths: string[]) => ({
  name,
  source: "registry.json",
  installedAt: "before",
  registryDependencies: [] as string[],
  files: paths.map((path) => ({ path, hash: computeHash(name) })),
});
const card = component("card", "ui/card.ts");
const panel = component("panel", "ui");
const save = (components: Record<string, ReturnType<typeof component>>) =>
  write(LOCKFILE_NAME, { lockfileVersion: 5, extension: "retain", components });
const project = () => openProject({ cwd: workspace.cwd, offline: true });

it("diagnoses a blocked legacy path, then removes only the requested owner", async () => {
  const local = Buffer.from([255, 0, 10, 87, 13, 10]);
  await write("ui", local);
  await write("regpick.config.mjs", 'throw new Error("must not load config")');
  await save({ card, panel });
  const before = await read(LOCKFILE_NAME);
  const doctor = await attempt("doctor", "--bases", "--json");
  expect(doctor.exitCode).toBe(1);
  expect(readResult(doctor.stdout)).toMatchObject({
    command: "doctor",
    status: "issues_found",
    components: [
      { name: "card", files: [{ path: "ui/card.ts", status: "blocked" }] },
      { name: "panel", files: [{ path: "ui", status: "modified" }] },
    ],
    issues: [
      {
        code: "path_conflict",
        reason: "parent_file",
        component: { name: "card", source: "registry.json" },
        path: "ui/card.ts",
        blockingPath: "ui",
      },
    ],
    mergeBases: { total: 2 },
  });
  const status = await attempt("status", "--json");
  expect(status.exitCode).toBe(0);
  expect(readResult(status.stdout)).toMatchObject({
    command: "status",
    issues: [{ code: "path_conflict", path: "ui/card.ts", blockingPath: "ui" }],
  });
  const human = await attempt("doctor");
  expect(human.exitCode).toBe(1);
  expect(human.stdout).toContain("ui/card.ts");
  expect(human.stdout).toContain("remove");
  const preview = await attempt("remove", "card", "--dry-run", "--json");
  expect(preview.exitCode).toBe(0);
  expect(readResult(preview.stdout)).toMatchObject({
    status: "preview",
    components: [{ name: "card", files: [{ path: "ui/card.ts", action: "keep_unsafe" }] }],
  });
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await readFile(file("ui"))).toEqual(local);
  await command("remove", "card", "--yes");
  expect(await lock()).toEqual({ lockfileVersion: 5, extension: "retain", components: { panel } });
  expect(await readFile(file("ui"))).toEqual(local);
  expect(await project().doctor()).toMatchObject({ status: "ok", issues: [] });
  expect(await workspace.files()).not.toContain(JOURNAL_NAME);
  expect(await workspace.files()).not.toContain(PROJECT_LOCK);
}, 15000);

it("keeps a deep untracked blocker, even when its bytes match the tracked child", async () => {
  await mkdir(file("src"));
  await write("src/ui", "card");
  await write("owned.ts", "card");
  await write("edited.ts", "local");
  await save({ card: component("card", "src/ui/nested/card.ts", "owned.ts", "edited.ts") });
  expect(await project().doctor()).toMatchObject({
    issues: [{ code: "path_conflict", path: "src/ui/nested/card.ts", blockingPath: "src/ui" }],
  });
  const plan = await project().plan({ kind: "remove", components: ["card"] });
  expect(plan).toMatchObject({
    status: "ready",
    view: {
      components: [
        { files: [{ action: "keep_unsafe" }, { action: "delete" }, { action: "keep_modified" }] },
      ],
    },
  });
  if (plan.status !== "ready") throw new Error(JSON.stringify(plan));
  const receipt = await openWriter({ cwd: workspace.cwd, offline: true }).apply(plan.ref, {
    project: true,
    packages: "deny",
  });
  expect(receipt.status).toBe("applied");
  expect(await read("src/ui")).toBe("card");
  expect(await read("edited.ts")).toBe("local");
  expect(await workspace.files()).not.toContain("owned.ts");
  expect((await lock()).components).toEqual({});
});

it("reports a directory replacing a tracked file and preserves its children", async () => {
  await mkdir(file("ui"));
  await write("ui/card.ts", "my card");
  await save({ panel, card });
  expect(await project().doctor()).toMatchObject({
    status: "issues_found",
    issues: [{ code: "path_conflict", path: "ui", reason: "directory" }],
    components: [{ files: [{ status: "blocked" }] }, { files: [{ status: "modified" }] }],
  });
  await command("remove", "panel", "--yes");
  expect((await lock()).components).toEqual({ card });
  expect(await read("ui/card.ts")).toBe("my card");
  expect(await project().doctor()).toMatchObject({ status: "ok" });
});

it("reports conflicting tracked paths even with neither path on disk", async () => {
  await save({ panel, card });
  expect(await project().doctor()).toMatchObject({
    status: "issues_found",
    issues: expect.arrayContaining([
      expect.objectContaining({ code: "missing_file", path: "ui" }),
      expect.objectContaining({ code: "missing_file", path: "ui/card.ts" }),
      expect.objectContaining({
        code: "path_conflict",
        path: "ui/card.ts",
        reason: "tracked_parent",
        blockingPath: "ui",
      }),
    ]),
  });
  await command("remove", "card", "--yes");
  expect((await lock()).components).toEqual({ panel });
  expect(await workspace.files()).not.toContain("ui");
});

it("refuses a stale removal if a blocked child becomes a matching regular file", async () => {
  await write("ui", "local data");
  await save({ card });
  const before = await read(LOCKFILE_NAME);
  const plan = await project().plan({ kind: "remove", components: ["card"] });
  if (plan.status !== "ready") throw new Error(JSON.stringify(plan));
  await unlink(file("ui"));
  await mkdir(file("ui"));
  await write("ui/card.ts", "card");
  expect(
    await openWriter({ cwd: workspace.cwd, offline: true }).apply(plan.ref, {
      project: true,
      packages: "deny",
    }),
  ).toEqual({ status: "stale" });
  expect(await read("ui/card.ts")).toBe("card");
  expect(await read(LOCKFILE_NAME)).toBe(before);
});

it("still checks dependencies, identical targets and protected paths before recovery", async () => {
  await write("ui", "local");
  await save({ card, panel: { ...panel, registryDependencies: ["card"] } });
  await expect(command("remove", "card", "--yes")).rejects.toThrow("panel requires card");
  await save({ card, duplicate: component("other", "./ui/card.ts") });
  await expect(command("remove", "card", "--yes")).rejects.toThrow("already owned");
  await save({ card: component("card", LOCKFILE_NAME + "/card.ts") });
  await expect(command("remove", "card", "--yes")).rejects.toThrow("Protected removal target");
  expect(await project().doctor()).toMatchObject({
    status: "error",
    error: { code: "ValidationError" },
  });
  expect(await read("ui")).toBe("local");
});

it("never treats a blocker behind an external directory link as a project file", async () => {
  await mkdir(file("../external"));
  await write("../external/ui", "card");
  await symlink(file("../external"), file("link"), "junction");
  await save({ card: component("card", "link/ui/card.ts") });
  expect(await project().doctor()).toMatchObject({
    status: "error",
    error: { code: "ValidationError", message: expect.stringContaining("outside project") },
  });
  expect(await project().plan({ kind: "remove", components: ["card"] })).toMatchObject({
    status: "ready",
    view: { components: [{ files: [{ action: "keep_external" }] }] },
  });
  await command("remove", "card", "--yes");
  expect(await read("../external/ui")).toBe("card");
});

it("keeps a blocker out of the removal journal and recovers the original lockfile after a crash", async () => {
  await write("ui", "edited");
  await write("owned.ts", "card");
  await save({ card: component("card", "ui/card.ts", "owned.ts"), panel });
  const before = await read(LOCKFILE_NAME);
  await write("stop.mjs", interruptAfter(LOCKFILE_NAME));
  const stopped = await execa(
    process.execPath,
    ["--import", "./stop.mjs", path.resolve("bin/regpick.js"), "remove", "card", "--yes"],
    { cwd: workspace.cwd, reject: false },
  );
  expect(stopped.exitCode, stopped.stderr).toBe(86);
  expect(JSON.parse(await read(JOURNAL_NAME))).toMatchObject({
    command: "remove",
    plannedFiles: [],
    backups: [{ path: "owned.ts", after: null }],
  });
  expect(await read("ui")).toBe("edited");
  await write("ui", "more edits");
  await command("init", "--yes");
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await read("owned.ts")).toBe("card");
  expect(await read("ui")).toBe("more edits");
  expect(await workspace.files()).not.toContain(JOURNAL_NAME);
}, 15000);

it("does not suppress unresolved links or allow a blocked write with overwrite", async () => {
  await save({ card });
  await write("ui", "local");
  await workspace.manifest({
    name: "card",
    files: [{ path: "card.ts", target: "ui/card.ts", content: "updated" }],
  });
  const before = await read(LOCKFILE_NAME);
  for (const kind of ["add", "update", "track"] as const) {
    const request = { registry: "registry.json", components: ["card"] };
    const plan = await project().plan(
      kind === "track" ? { kind, ...request } : { kind, ...request, overwrite: true },
    );
    expect(plan.status).toBe("error");
  }
  expect(await read("ui")).toBe("local");
  await unlink(file("ui"));
  await symlink(file("unavailable"), file("ui"), "junction");
  for (const result of [
    await project().doctor(),
    await project().plan({ kind: "remove", components: ["card"] }),
  ])
    expect(result).toMatchObject({ status: "error", error: { code: "FileSystemError" } });
  expect(await read(LOCKFILE_NAME)).toBe(before);
});
