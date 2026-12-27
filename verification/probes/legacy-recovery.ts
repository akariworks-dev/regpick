import { mkdir, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { computeHash } from "../../src/core/hash.js";
import { LOCKFILE_NAME } from "../../src/domain/models/state.js";
import { withProject } from "./project.js";

const layouts = ["file", "directory", "absent"] as const;
const owners = ["single", "both", "dependent"] as const;
type Layout = (typeof layouts)[number];
type Owners = (typeof owners)[number];

const record = (name: string, path: string, registryDependencies: string[] = []) => ({
  name,
  installedAt: "original",
  source: "registry.json",
  registryDependencies,
  files: [{ path, hash: computeHash(name) }],
});

// Older releases could leave both targets in a v5 lockfile. Construct that
// exact input offline, since add now rejects it before touching the checkout.
async function observe(layout: Layout, claims: Owners, restore: boolean) {
  return withProject(`legacy ${layout} ${claims} ${restore}`, async (fixture) => {
    const { cwd, project, read, write, erase, apply } = fixture;
    const directory = layout === "directory";
    const parent = "ui";
    const child = "ui/card.ts";
    const stale = directory ? parent : child;
    const local = directory ? child : parent;
    const kept =
      claims === "single"
        ? {}
        : { kept: record("kept", local, claims === "dependent" ? ["old"] : []) };
    const state = {
      lockfileVersion: 5,
      extension: "keep",
      components: { ...kept, old: record("old", stale) },
    };
    const before = JSON.stringify(state);
    await write(LOCKFILE_NAME, before);
    if (directory) await mkdir(join(cwd, parent));
    if (layout !== "absent") await write(local, "local edit");
    const doctor = await project.doctor();
    const status = await project.status();
    const finding =
      doctor.status === "issues_found"
        ? doctor.issues.find((issue) => issue.code === "path_conflict" && issue.path === stale)
        : undefined;
    const reason =
      finding?.code === "path_conflict" && finding.blockingPath === parent
        ? finding.reason
        : "none";
    const plan = await project.plan({ kind: "remove", components: ["old"] });
    const action =
      plan.status === "ready"
        ? plan.view.components[0].files[0].action
        : plan.status === "error" &&
            plan.error.code === "ValidationError" &&
            plan.error.details &&
            "dependents" in plan.error.details
          ? "dependent"
          : "failed";
    const readOnly =
      (await read(LOCKFILE_NAME)) === before &&
      (layout === "absent"
        ? !(await readdir(cwd)).includes(parent)
        : (await read(local)) === "local edit");
    if (restore) {
      if (layout !== "absent") await erase(local);
      if (directory) await rmdir(join(cwd, parent));
      else await mkdir(join(cwd, parent));
      await write(stale, "old");
    }
    const receipt = plan.status === "ready" ? (await apply(plan.ref)).status : "none";
    const after = await read(LOCKFILE_NAME);
    const entries = await readdir(cwd);
    const preserved = restore
      ? (await read(stale)) === "old"
      : layout === "absent"
        ? !entries.includes(parent)
        : (await read(local)) === "local edit";
    return {
      reason,
      reported:
        status.status === "issues_found" &&
        doctor.status === "issues_found" &&
        isDeepStrictEqual(status.issues, doctor.issues),
      action,
      readOnly,
      receipt,
      preserved,
      unchanged: after === before,
      detached: isDeepStrictEqual(JSON.parse(after), { ...state, components: kept }),
      health: (await project.doctor()).status,
    };
  });
}

type Result = Awaited<ReturnType<typeof observe>>;
export const legacy: Record<string, Record<string, Record<string, Result>>> = {};
for (const layout of layouts) {
  legacy[layout] = {};
  for (const claims of owners) {
    if (layout === "absent" && claims === "single") continue;
    const stable = await observe(layout, claims, false);
    legacy[layout][claims] = { stable };
    if (claims !== "dependent")
      legacy[layout][claims].restored = await observe(layout, claims, true);
  }
}
