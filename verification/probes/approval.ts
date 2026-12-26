import assert from "node:assert/strict";
import { LOCKFILE_VERSION } from "../../src/adapters/lockfile/schema.js";
import { computeHash } from "../../src/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import type { State, Step } from "../check.js";
import { withProject, type Fixture } from "./project.js";

type Kind = "add" | "track" | "update" | "remove";
async function replay(
  { project, write, read, snapshot, apply, commit }: Fixture,
  kind: Kind,
  review: State,
  outcome: State,
) {
  const registry = "./registry.json";
  const file = "card.ts";
  const plan = (kind: Kind) => project.plan({ kind, registry, components: ["card"] });
  const publish = (content: string) =>
    write(
      registry,
      JSON.stringify({
        items: [{ name: "card", files: [{ path: file, target: file, content }] }],
      }),
    );
  await write(LOCKFILE_NAME, JSON.stringify({ lockfileVersion: LOCKFILE_VERSION, components: {} }));
  await publish("base");
  if (kind === "track") await write(file, "base");
  if (kind === "update" || kind === "remove") {
    const add = await plan("add");
    assert(add.status === "ready", JSON.stringify(add));
    await commit(add.ref);
    if (kind === "update") await publish("next");
  }
  const approved = await plan(kind);
  assert(approved.status === "ready", JSON.stringify(approved));

  // Only the journal's presence matters. The reviewed writer must not
  // interpret it or perform recovery, even when the approval is stale.
  if (review.pending) await write(JOURNAL_NAME, "pending");
  if (review.revised) await write(LOCKFILE_NAME, (await read(LOCKFILE_NAME)) + "\n");
  if (review.edited) await write(file, "local");
  const before = await snapshot();
  if (outcome.stage === "blocked") {
    const receipt = await apply(approved.ref);
    assert.deepEqual(receipt, { status: review.pending ? "recovery_required" : "stale" });
    assert.deepEqual(await snapshot(), before);
    return;
  }
  assert.equal(outcome.stage, "published");
  await commit(approved.ref);
  const after = await snapshot();
  const { components }: ProjectState = JSON.parse(after[LOCKFILE_NAME]);
  const expected = kind === "remove" ? [] : [file];
  assert.deepEqual(Object.keys(after), [...expected, "registry.json", LOCKFILE_NAME].sort());
  assert.equal(after["registry.json"], before["registry.json"]);
  assert.deepEqual(Object.keys(components), kind === "remove" ? [] : ["card"]);
  if (kind !== "remove") {
    const text = kind === "update" ? "next" : "base";
    assert.equal(after[file], text);
    assert.deepEqual(components.card.files, [{ path: file, hash: computeHash(text) }]);
  }
}

export async function replayApprovals(steps: Step[]) {
  const admissions = steps.filter((s) => s.action === "admit" && s.from.stage === "review");
  const seen = new Set<string>();
  const kinds = ["add", "track", "update", "remove"] as const;
  for (const { from, to } of admissions) {
    const { pending, revised, edited } = from;
    const label = JSON.stringify({ pending, revised, edited });
    assert(!seen.has(label), "Duplicate admission " + label);
    seen.add(label);
    // A changed file can pass admission. Follow the unbroken session to
    // the final publication check before comparing the writer's receipt.
    const outcome =
      to.stage === "blocked" ? to : steps.find((s) => s.from === to && s.action === "publish")?.to;
    assert(outcome, "Missing publication for " + label);
    for (const kind of kinds)
      await withProject(kind + " " + label, (fixture) => replay(fixture, kind, from, outcome));
  }
  assert.equal(seen.size, 8, "Missing approval conditions");
  console.log(`  Replayed ${seen.size * kinds.length} approvals through the Project API`);
}
