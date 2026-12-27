import { Effect } from "effect";
import { cp, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { useProject } from "@/__tests__/helpers/project.js";
import { computeHash } from "@/core/hash.js";
import { BASE_DIRECTORY, LOCKFILE_NAME } from "@/domain/models/state.js";
import { ProjectLive } from "@/adapters/projectLayer.js";
import { rejectPending, withWriteSession } from "@/transactions/session.js";
import { planOperation } from "../operations.js";
import { projectOptions } from "../context.js";
import type { Operation } from "../contract.js";
import { applyOperation, saveOriginals } from "../apply.js";

const project = useProject();
const { read, write } = project;
const registry = "registry.json";
const component = (name: string) => ({
  name,
  files: [{ path: name + ".ts", target: name + ".ts", content: name }],
});
beforeEach(() => project.manifest(component("demo")));

const plan = (request: Operation) =>
  Effect.runPromise(
    planOperation(projectOptions({ cwd: project.cwd }), request, []).pipe(
      Effect.provide(ProjectLive),
    ),
  );
type WriteServices = Effect.Services<ReturnType<typeof applyOperation>>;
const execute = <A, E>(operation: Effect.Effect<A, E, WriteServices>, cwd = project.cwd) =>
  Effect.runPromise(
    withWriteSession(cwd, rejectPending, operation).pipe(Effect.provide(ProjectLive)),
  );

it.each(["track", "remove"] as const)(
  "rejects a %s plan in a different project even with identical contents",
  async (kind) => {
    if (kind === "remove") await project.command("add", registry, "demo", "--yes");
    else await write("demo.ts", "demo");
    const other = path.join(project.root, "other");
    await cp(project.cwd, other, { recursive: true });
    const lock = kind === "remove" ? await read(LOCKFILE_NAME) : undefined;
    const result = await plan({
      kind,
      registry,
      components: ["demo"],
      ...(kind === "track" && { portable: true }),
    });
    if (result.status !== "ready" || (result.kind !== "track" && result.kind !== "remove"))
      throw new Error("Expected a writable plan");
    await expect(execute(applyOperation(result), other)).rejects.toThrow(/different project/);
    for (const dir of [project.cwd, other]) {
      expect(await readFile(path.join(dir, "demo.ts"), "utf8")).toBe("demo");
      if (lock) expect(await readFile(path.join(dir, LOCKFILE_NAME), "utf8")).toBe(lock);
      else expect((await readdir(dir)).sort()).toEqual(["demo.ts", registry]);
    }
  },
);

it("does not save portable originals for an add plan invalidated before apply", async () => {
  const add = await plan({ kind: "add", registry, components: ["demo"], portable: true });
  if (add.status !== "ready" || add.kind !== "add") throw new Error("Expected an add plan");
  const state = JSON.stringify({ lockfileVersion: 5, components: {} });
  await write(LOCKFILE_NAME, state);
  await expect(execute(applyOperation({ ...add, packages: "deny" }))).rejects.toThrow(
    /lockfile changed while planning/,
  );
  expect(await read(LOCKFILE_NAME)).toBe(state);
  expect(await project.files()).toEqual([registry, LOCKFILE_NAME].sort());
});

it("rechecks a retained portable original before saving a partial add", async () => {
  await project.command("add", registry, "demo", "--portable", "--yes");
  await write("regpick.config.json", { install: { overwritePolicy: "skip" } });
  await write("demo.ts", "local");
  await project.manifest({
    name: "demo",
    files: [...component("demo").files, ...component("other").files],
  });
  const before = await read(LOCKFILE_NAME);
  const partial = await plan({ kind: "add", registry, components: ["demo"] });
  if (partial.status !== "ready" || partial.kind !== "add") throw new Error("Expected an add plan");
  const original = path.join(BASE_DIRECTORY, computeHash("demo"));
  await write(original, "changed");
  await expect(execute(applyOperation({ ...partial, packages: "deny" }))).rejects.toThrow(
    /inputs changed while planning/i,
  );
  expect(await read(original)).toBe("changed");
  expect(await readdir(project.file(BASE_DIRECTORY))).toEqual([computeHash("demo")]);
  expect(await read(LOCKFILE_NAME)).toBe(before);
  expect(await read("demo.ts")).toBe("local");
  expect(await project.files()).not.toContain("other.ts");
});

it("checks the original lockfile when only merge bases would be saved", async () => {
  await project.command("add", registry, "demo", "--yes");
  const update = await plan({ kind: "update", saveBase: true });
  if (update.status !== "unchanged" || update.kind !== "update")
    throw new Error("Expected unchanged");
  expect(update.pending.bases).toHaveLength(1);
  const changed = (await read(LOCKFILE_NAME)) + "\n";
  await write(LOCKFILE_NAME, changed);
  await expect(execute(saveOriginals(update.pending))).rejects.toThrow(
    /lockfile changed while planning/,
  );
  expect(await read(LOCKFILE_NAME)).toBe(changed);
  expect(await readdir(project.root)).not.toContain("cache");
});

it("keeps blocked and unchanged tracking results free of execution data", async () => {
  await project.manifest(component("first"), component("second"));
  await write("first.ts", "first");
  await write("second.ts", "local edit");
  const track = () =>
    plan({ kind: "track", registry, components: ["first", "second"], portable: true });
  const blocked = await track();
  if (blocked.status !== "blocked") throw new Error("Expected blocked tracking");
  expect(Object.keys(blocked.pending)).toEqual(["result"]);
  expect(blocked.pending.result.components.map(({ action }) => action)).toEqual([
    "track",
    "blocked",
  ]);
  expect(await project.files()).toEqual(["first.ts", registry, "second.ts"]);
  await write("second.ts", "second");
  const ready = await track();
  if (ready.status !== "ready" || ready.kind !== "track")
    throw new Error("Expected verified tracking");
  await execute(applyOperation(ready));
  const unchanged = await track();
  if (unchanged.status !== "unchanged" || unchanged.kind !== "track")
    throw new Error("Expected unchanged tracking");
  expect(Object.keys(unchanged.pending)).toEqual(["result"]);
  expect(unchanged.pending.result.status).toBe("already_tracked");
});
