import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { interruptAfter } from "../../src/__tests__/helpers/interrupt.js";
import { discardBackups } from "../../src/adapters/journal/backups.js";
import type { JournalEntry } from "../../src/adapters/journal/schema.js";
import { JOURNAL_NAME } from "../../src/domain/models/state.js";
import { pauseCli, runCli } from "./cli.js";
import { withProject } from "./project.js";
import { recoverProject } from "./recovery.js";

const kinds = ["replace", "create", "delete"] as const;
const points = ["stable", "before", "between", "after"] as const;
const first = "first.ts";
const second = "second.ts";
const edit = "local edit";

async function observe(kind: (typeof kinds)[number], point: (typeof points)[number]) {
  return withProject(
    `recover ${kind} ${point}`,
    async ({ cwd, project, commit, write, read, snapshot }) => {
      const registry = "registry.json";
      const files = [first, second].map((target) => ({
        path: target,
        target,
        content: "installed",
      }));
      await write(registry, JSON.stringify({ name: "card", files }));
      if (kind === "delete") {
        const add = await project.plan({ kind: "add", registry, components: ["card"] });
        assert(add.status === "ready", JSON.stringify(add));
        await commit(add.ref);
      } else {
        await write(first, "old first");
        if (kind === "replace") await write(second, "old second");
      }
      const original = await snapshot();
      const command =
        kind === "delete"
          ? ["remove", "card", "--yes"]
          : ["add", registry, "card", "--yes", "--overwrite", "--offline"];
      const stopped = await runCli(cwd, command, interruptAfter("commit_files"));
      assert.equal(stopped.exitCode, 86, stopped.stderr);
      const journal = await read(JOURNAL_NAME);
      const entry: JournalEntry = JSON.parse(journal);
      try {
        let completed: boolean;
        if (point === "before" || point === "stable") {
          if (point === "before") await write(second, edit);
          completed = await recoverProject(cwd).then(
            () => true,
            (error) => {
              assert.match(String(error), /changed since installation/i);
              return false;
            },
          );
        } else {
          const run = await pauseCli(
            cwd,
            ["init", "--force", "--yes"],
            point === "between" ? first : second,
            () => write(second, edit),
          );
          completed = run.exitCode === 0;
          if (!completed) assert.match(run.stderr, /changed since installation/i);
        }
        const observed = await snapshot();
        const saved = observed[second] === edit;
        const restored = observed[first] === original[first];
        const retained = observed[JOURNAL_NAME] === journal;
        let repeatSafe = false;
        if (!completed && retained) {
          const retry = await recoverProject(cwd).then(
            () => false,
            () => true,
          );
          repeatSafe = retry && isDeepStrictEqual(await snapshot(), observed);
          // Keep the edit under a separate name and reconstruct the interrupted
          // bytes. Regpick may now use its original backups on the next retry.
          await rename(join(cwd, second), join(cwd, "saved.ts"));
          if (kind !== "delete") await write(second, "installed");
          await recoverProject(cwd);
        }
        const final = await snapshot();
        if (point === "after" && completed) delete final["regpick.config.mjs"];
        const expected = { ...original };
        if (point === "after") expected[second] = edit;
        if (point === "before" || point === "between") expected["saved.ts"] = edit;
        return {
          completed,
          saved,
          restored,
          retained,
          repeatSafe,
          clean: isDeepStrictEqual(final, expected),
        };
      } finally {
        await discardBackups(cwd, entry);
      }
    },
  );
}

type Result = Awaited<ReturnType<typeof observe>>;
export const edits: Record<string, Record<string, Result>> = {};
for (const kind of kinds) {
  edits[kind] = {};
  for (const point of points) edits[kind][point] = await observe(kind, point);
}
