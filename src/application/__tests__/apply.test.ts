import { Effect } from "effect";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { computeHash } from "@/core/hash.js";
import { LOCKFILE_NAME } from "@/domain/models/state.js";
import { ProjectLive } from "@/execution/projectLayer.js";
import { planOperation } from "@/project/operations.js";
import { projectOptions } from "@/projectOptions.js";
import { rejectPending, withWriteSession } from "@/transactions/session.js";
import { applyOperation, saveOriginals } from "../apply.js";

it.each(["track", "remove"] as const)(
  "rejects a %s plan from a different project before writing",
  async (kind) => {
    const root = await mkdtemp(path.join(tmpdir(), "regpick-apply-"));
    const source = path.join(root, "source");
    const other = path.join(root, "other");
    try {
      const registry = "registry.json";
      const file = { path: "demo.ts", target: "demo.ts", content: "demo" };
      const state = JSON.stringify({
        lockfileVersion: 5,
        components: {
          demo: {
            name: "demo",
            source: registry,
            installedAt: "before",
            files: [{ path: file.path, hash: computeHash(file.content) }],
          },
        },
      });
      for (const cwd of [source, other]) {
        await mkdir(cwd);
        await writeFile(
          path.join(cwd, registry),
          JSON.stringify([{ name: "demo", files: [file] }]),
        );
        await writeFile(path.join(cwd, file.path), file.content);
        if (kind === "remove") await writeFile(path.join(cwd, LOCKFILE_NAME), state);
      }
      const plan = await Effect.runPromise(
        planOperation(
          projectOptions({ cwd: source }),
          { kind, registry, components: ["demo"], ...(kind === "track" && { portable: true }) },
          [],
        ).pipe(Effect.provide(ProjectLive)),
      );
      if (plan.status !== "ready" || (plan.kind !== "track" && plan.kind !== "remove"))
        throw new Error("Expected a writable plan");
      const result = await Effect.runPromise(
        withWriteSession(other, rejectPending, applyOperation(plan)).pipe(
          Effect.provide(ProjectLive),
          Effect.result,
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ValidationError", message: "The plan belongs to a different project." },
      });
      for (const cwd of [source, other]) {
        expect(await readFile(path.join(cwd, file.path), "utf8")).toBe(file.content);
        if (kind === "remove")
          expect(await readFile(path.join(cwd, LOCKFILE_NAME), "utf8")).toBe(state);
        else expect((await readdir(cwd)).sort()).toEqual([file.path, registry]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("does not save portable originals for an add plan invalidated before apply", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "regpick-stale-add-"));
  try {
    const registry = "registry.json";
    const file = { path: "demo.ts", target: "demo.ts", content: "demo" };
    await writeFile(path.join(cwd, registry), JSON.stringify([{ name: "demo", files: [file] }]));
    const plan = await Effect.runPromise(
      planOperation(
        projectOptions({ cwd }),
        {
          kind: "add",
          registry,
          components: ["demo"],
          portable: true,
        },
        [],
      ).pipe(Effect.provide(ProjectLive)),
    );
    if (plan.status !== "ready" || plan.kind !== "add") throw new Error("Expected an add plan");
    const state = JSON.stringify({ lockfileVersion: 5, components: {} });
    await writeFile(path.join(cwd, LOCKFILE_NAME), state);
    await expect(
      Effect.runPromise(
        withWriteSession(
          plan.pending.plan.cwd,
          rejectPending,
          applyOperation({ ...plan, packages: "deny" }),
        ).pipe(Effect.provide(ProjectLive)),
      ),
    ).rejects.toThrow(/lockfile changed while planning/);
    expect(await readFile(path.join(cwd, LOCKFILE_NAME), "utf8")).toBe(state);
    expect((await readdir(cwd)).sort()).toEqual([registry, LOCKFILE_NAME].sort());
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("checks the original lockfile even when only merge bases would be saved", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "regpick-unchanged-"));
  try {
    const context = projectOptions({ cwd: root });
    const registry = "registry.json";
    const file = { path: "demo.ts", target: "demo.ts", content: "demo" };
    await writeFile(path.join(root, registry), JSON.stringify([{ name: "demo", files: [file] }]));
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const add = yield* planOperation(
          context,
          { kind: "add", registry, components: ["demo"] },
          [],
        );
        if (add.status !== "ready" || add.kind !== "add") throw new Error("Expected an add plan");
        yield* withWriteSession(
          context.cwd,
          rejectPending,
          applyOperation({ ...add, packages: "deny" }),
        );
        return yield* planOperation(context, { kind: "update", saveBase: true }, []);
      }).pipe(Effect.provide(ProjectLive)),
    );
    if (plan.status !== "unchanged" || plan.kind !== "update")
      throw new Error("Expected unchanged");
    expect(plan.pending.bases).toHaveLength(1);
    const filePath = path.join(root, LOCKFILE_NAME);
    const changed = (await readFile(filePath, "utf8")) + "\n";
    await writeFile(filePath, changed);
    await expect(
      Effect.runPromise(
        withWriteSession(context.cwd, rejectPending, saveOriginals(plan.pending)).pipe(
          Effect.provide(ProjectLive),
        ),
      ),
    ).rejects.toThrow(/lockfile changed while planning/);
    expect(await readFile(filePath, "utf8")).toBe(changed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps blocked and unchanged tracking results free of execution data", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "regpick-track-state-"));
  try {
    const registry = "registry.json";
    const components = ["first", "second"] as const;
    const items = components.map((name) => ({
      name,
      files: [{ path: name + ".ts", target: name + ".ts", content: name }],
    }));
    await writeFile(path.join(cwd, registry), JSON.stringify(items));
    await writeFile(path.join(cwd, "first.ts"), "first");
    await writeFile(path.join(cwd, "second.ts"), "local edit");
    const plan = () =>
      Effect.runPromise(
        planOperation(
          projectOptions({ cwd }),
          { kind: "track", registry, components, portable: true },
          [],
        ).pipe(Effect.provide(ProjectLive)),
      );
    const blocked = await plan();
    if (blocked.status !== "blocked") throw new Error("Expected blocked tracking");
    expect(Object.keys(blocked.pending)).toEqual(["result"]);
    expect(blocked.pending.result.components.map(({ action }) => action)).toEqual([
      "track",
      "blocked",
    ]);
    expect((await readdir(cwd)).sort()).toEqual(["first.ts", registry, "second.ts"]);

    await writeFile(path.join(cwd, "second.ts"), "second");
    const ready = await plan();
    if (ready.status !== "ready" || ready.kind !== "track")
      throw new Error("Expected verified tracking");
    await Effect.runPromise(
      withWriteSession(ready.pending.cwd, rejectPending, applyOperation(ready)).pipe(
        Effect.provide(ProjectLive),
      ),
    );
    const unchanged = await plan();
    if (unchanged.status !== "unchanged" || unchanged.kind !== "track")
      throw new Error("Expected unchanged tracking");
    expect(Object.keys(unchanged.pending)).toEqual(["result"]);
    expect(unchanged.pending.result.status).toBe("already_tracked");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
