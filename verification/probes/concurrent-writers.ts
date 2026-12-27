import assert from "node:assert/strict";
import { readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pauseCli } from "./cli.js";
import {
  JOURNAL_NAME,
  LOCKFILE_NAME,
  PROJECT_LOCK,
  type ProjectState,
} from "../../src/domain/models/state.js";
import { withProject } from "./project.js";
import { recoverProject } from "./recovery.js";

const registry = "registry.json";
const points = { file: "alpha.ts", lock: LOCKFILE_NAME, committed: "commit_lockfile" } as const;
type Point = keyof typeof points;

async function observe(alias: boolean, point: Point, crash: boolean) {
  return withProject(
    `writers ${alias} ${point} ${crash}`,
    async ({ cwd, project, apply, write, read, snapshot }) => {
      const first = alias ? join(cwd, "..", "alias") : cwd;
      if (alias) await symlink(cwd, first, "junction");
      const items = ["alpha", "beta"].map((name) => ({
        name,
        files: [{ path: name + ".ts", target: name + ".ts", content: name }],
      }));
      const manifest = JSON.stringify({ items });
      await write(registry, manifest);
      const plan = await project.plan({ kind: "add", registry, components: ["beta"] });
      assert(plan.status === "ready", JSON.stringify(plan));

      async function live() {
        const entries: Record<string, string> = {};
        for (const name of await readdir(cwd)) {
          entries[name] =
            name === PROJECT_LOCK ? (await readdir(join(cwd, name))).join() : await read(name);
        }
        return entries;
      }
      const command = ["add", registry, "alpha", "--yes", "--offline"];
      const active = await pauseCli(
        first,
        command,
        points[point],
        async () => {
          const before = await live();
          assert(before[PROJECT_LOCK] && before[JOURNAL_NAME]);
          const run = await apply(plan.ref);
          const refused =
            run.status === "error" &&
            run.error.code === "FileSystemError" &&
            run.error.message.includes("Another regpick operation is active");
          return { refused, preserved: isDeepStrictEqual(before, await live()) };
        },
        crash,
      );
      assert.equal(active.exitCode, crash ? 86 : 0, active.stderr);

      const before = await live();
      // A dead owner's marker may be reclaimed. Its journal still requires
      // explicit recovery before an approved SDK operation can run.
      if (crash) delete before[PROJECT_LOCK];
      const retry = (await apply(plan.ref)).status;
      const retrySafe = isDeepStrictEqual(before, await snapshot());
      if (crash) await recoverProject(cwd);
      const recovered = await snapshot();
      const committed = !crash || point === "committed";
      const stable = committed
        ? isDeepStrictEqual(recovered, {
            [registry]: manifest,
            "alpha.ts": "alpha",
            [LOCKFILE_NAME]: before[LOCKFILE_NAME],
          })
        : isDeepStrictEqual(recovered, { [registry]: manifest });
      const final = (await apply(plan.ref)).status;
      const output = await snapshot();
      const state: ProjectState = JSON.parse(output[LOCKFILE_NAME] ?? '{"components":{}}');
      const owner = committed ? "alpha" : "beta";
      const single =
        isDeepStrictEqual(Object.keys(state.components), [owner]) &&
        isDeepStrictEqual(output, {
          [registry]: manifest,
          [owner + ".ts"]: owner,
          [LOCKFILE_NAME]: output[LOCKFILE_NAME],
        });
      return { ...active.result, retry, retrySafe, stable, final, single };
    },
  );
}
type Result = Awaited<ReturnType<typeof observe>>;
export const writers: Record<string, Record<string, Record<string, Result>>> = {
  direct: {},
  alias: {},
};
for (const name of Object.keys(writers)) {
  for (const point of Object.keys(points) as Point[]) {
    writers[name][point] = {
      finish: await observe(name === "alias", point, false),
      crash: await observe(name === "alias", point, true),
    };
  }
}
