import { computeHash, LOCKFILE_NAME, type ProjectState } from "./state.js";
import assert from "node:assert/strict";
import { observe } from "./core.js";
import type { Step } from "../check.js";
import { withProject } from "./project.js";

const revisions = {
  shift: ["BABAA", "AABABA"],
  loss: ["AABAAA", "BAABA"],
  unique: ["AABAAA", "XAABAAA"],
} as const;
const sides = ["local", "registry"] as const;
const targets = ["header", "middle", "footer"] as const;
type Revision = keyof typeof revisions;
type Side = (typeof sides)[number];
type Target = (typeof targets)[number];

const lines = (block: string) => ["header", "before", ...block, "after", "footer"];
const text = (lines: string[]) => lines.join("\n") + "\n";
function files(key: Revision, side: Side, target: Target) {
  const [before, after] = revisions[key];
  const base = lines(before);
  const revised = lines(after);
  const edit = text(base.with(target === "header" ? 0 : target === "footer" ? -1 : 3, "custom"));
  const [local, incoming] = side === "local" ? [edit, text(revised)] : [text(revised), edit];
  return { base: text(base), local, incoming, revised };
}

// Report a position only if every other line also matches the revised text.
async function position({ base, local, incoming, revised }: ReturnType<typeof files>) {
  const answer = await observe<{ content: string } | { issue: string }>("merge", {
    base,
    local,
    incoming,
  });
  if ("issue" in answer) return answer.issue;
  for (const [place, index] of Object.entries({
    header: 0,
    first: 2,
    third: 4,
    fourth: 5,
    footer: -1,
  }))
    if (answer.content === text(revised.with(index, "custom"))) return place;
  return "unexpected";
}

export const merge: Record<string, Record<string, Record<string, string>>> = {};
for (const key of Object.keys(revisions) as Revision[]) {
  merge[key] = {};
  for (const side of sides) {
    merge[key][side] = {};
    for (const target of targets)
      merge[key][side][target] = await position(files(key, side, target));
  }
}

// Distinct histories can have the same three files. Replay each observable
// case once, including a real commit whenever a merge is unambiguous.
export async function replayMerge(steps: Step[]) {
  const seen = new Set<string>();
  for (const { from, to, action } of steps) {
    if (!action.startsWith("combine(")) continue;
    const key =
      from.history === "unique"
        ? "unique"
        : from.history === "early" || from.history === "late"
          ? "shift"
          : "loss";
    const side = sides.find((s) => s === to.editor);
    const target = targets.find((t) => t === from.target);
    assert(side && target);
    const label = `merge ${key} ${side} ${target}`;
    if (seen.has(label)) continue;
    seen.add(label);
    const { base, local, incoming, revised } = files(key, side, target);
    await withProject(label, async ({ write, project, commit, read, snapshot }) => {
      const registry = "registry.json";
      const file = "card.ts";
      const publish = (content: string) =>
        write(
          registry,
          JSON.stringify({
            items: [{ name: "card", files: [{ path: file, target: file, content }] }],
          }),
        );
      await publish(base);
      const add = await project.plan({
        kind: "add",
        components: ["card"],
        registry,
        saveBase: true,
      });
      assert(add.status === "ready", JSON.stringify(add));
      await commit(add.ref);
      await write(file, local);
      await publish(incoming);
      const before = await snapshot();
      const plan = await project.plan({ kind: "update", merge: true });
      assert.deepEqual(await snapshot(), before);
      if (to.result === "overlap") {
        assert(plan.status === "needs_decision", JSON.stringify(plan));
        assert.deepEqual(
          plan.questions.map((q) => [q.path, q.issue]),
          [[file, "overlap"]],
        );
        return;
      }
      assert(plan.status === "ready", JSON.stringify(plan));
      assert.equal(plan.view.components[0].files.details[0].action, "merge");
      await commit(plan.ref);
      const index = target === "header" ? 0 : target === "footer" ? -1 : 4;
      assert.equal(await read(file), text(revised.with(index, "custom")));
      const state: ProjectState = JSON.parse(await read(LOCKFILE_NAME));
      assert.equal(state.components.card.files[0].hash, computeHash(incoming));
    });
  }
  assert.equal(seen.size, Object.keys(revisions).length * sides.length * targets.length);
  console.log(`  Replayed ${seen.size} three-way merges through the Project API`);
}
