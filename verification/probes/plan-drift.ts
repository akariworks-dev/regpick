import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { LOCKFILE_VERSION } from "../../src/adapters/lockfile/schema.js";
import { computeHash } from "../../src/core/hash.js";
import { LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import { withProject } from "./project.js";

const kinds = ["add", "update", "track", "remove"] as const;
type Kind = (typeof kinds)[number];
const registry = "registry.json";
const target = "card.ts";
const publish = (content: string) =>
  JSON.stringify({
    name: "card",
    files: [{ path: target, target, content }],
  });
const changes = {
  source: [registry, publish("unapproved")],
  target: [target, "local edit"],
  manifest: ["package.json", '{"name":"changed"}'],
  config: ["regpick.config.json", "{}"],
  lock: [LOCKFILE_NAME, ""],
  unrelated: ["notes.txt", "local notes"],
} as const;
type Change = keyof typeof changes;

// Submit the original serialized reference after an edit, with or without
// restoring the exact inputs. Even overwrite requires a fresh approval.
async function observe(kind: Kind, change: Change, restore: boolean) {
  return withProject(
    `${kind} ${change} ${restore}`,
    async ({ project, write, erase, snapshot, apply, commit }) => {
      const components = ["card"];
      const expected = kind === "update" ? "next" : "base";
      await write("package.json", '{"name":"project"}');
      await write(registry, publish("base"));
      if (kind === "update" || kind === "remove") {
        const add = await project.plan({ kind: "add", registry, components });
        assert(add.status === "ready", JSON.stringify(add));
        await commit(add.ref);
        if (kind === "update") await write(registry, publish(expected));
      } else await write(target, kind === "track" ? expected : "before");

      const plan = await project.plan(
        kind === "remove"
          ? { kind, components }
          : kind === "track"
            ? { kind, registry, components }
            : { kind, registry, components, overwrite: true },
      );
      assert(plan.status === "ready", JSON.stringify(plan));
      const [file, text] = changes[change];
      const original = (await snapshot())[file];
      const empty = JSON.stringify({ lockfileVersion: LOCKFILE_VERSION, components: {} });
      await write(file, change === "lock" ? (original ?? empty) + "\n" : text);
      if (restore) {
        if (original === undefined) await erase(file);
        else await write(file, original);
      }
      const before = await snapshot();
      const receipt = await apply(plan.ref);
      const after = await snapshot();
      const untouched = isDeepStrictEqual(before, after);
      const output = { ...before };
      if (kind === "remove") delete output[target];
      else output[target] = expected;
      output[LOCKFILE_NAME] = after[LOCKFILE_NAME];
      const state: ProjectState = JSON.parse(after[LOCKFILE_NAME] ?? empty);
      const record = state.components.card;
      const matches =
        !!after[LOCKFILE_NAME] &&
        isDeepStrictEqual(after, output) &&
        receipt.status === "applied" &&
        receipt.planId === plan.ref.planId &&
        (kind === "remove" ? !record : record?.files[0]?.hash === computeHash(expected));
      return { status: receipt.status, untouched, matches };
    },
  );
}
type Pair = Record<string, Awaited<ReturnType<typeof observe>>>;
export const drift: Record<string, Record<string, Pair>> = {};
for (const kind of kinds) {
  drift[kind] = {};
  for (const change of Object.keys(changes) as Change[]) {
    drift[kind][change] = {
      edited: await observe(kind, change, false),
      restored: await observe(kind, change, true),
    };
  }
}
