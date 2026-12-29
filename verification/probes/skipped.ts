import assert from "node:assert/strict";
import { LOCKFILE_NAME, type ProjectState } from "./state.js";
import type { Step } from "../check.js";
import { type Fixture, withProject } from "./project.js";

const target = "personal.ts";
const sibling = "card.ts";
const selection = { registry: "./registry.json", components: ["card"] };
const requests = {
  update: { kind: "update" },
  overwriteUpdate: { kind: "update", overwrite: true },
  add: { kind: "add" },
  overwriteAdd: { kind: "add", overwrite: true },
} as const;
const gaps = ["direct", "add", "update"] as const;
type Gap = (typeof gaps)[number];
type Request = keyof typeof requests;

async function record({ read }: Fixture) {
  const state: ProjectState = JSON.parse(await read(LOCKFILE_NAME));
  return state.components.card;
}

// Always change a sibling so Regpick must write a new component record,
// including when the registry temporarily stops supplying the skipped path.
async function prepare(fixture: Fixture, origin: "add" | "update" | "policy", gap: Gap) {
  const { project, write, commit } = fixture;
  function publish(content: string, offered: boolean) {
    const files = (offered ? [sibling, target] : [sibling]).map((path) => ({
      path,
      target: path,
      content,
    }));
    return write(selection.registry, JSON.stringify({ items: [{ name: "card", files }] }));
  }
  if (origin === "update") {
    await publish("base", false);
    const add = await project.plan({ ...selection, kind: "add" });
    assert(add.status === "ready", JSON.stringify(add));
    await commit(add.ref);
  }
  await publish("initial", true);
  await write(target, "local");
  const config = "regpick.config.json";
  if (origin === "policy") await write(config, '{"install":{"overwritePolicy":"skip"}}');
  const draft = await project.plan({ ...selection, kind: origin === "update" ? "update" : "add" });
  if (origin === "policy") {
    assert(draft.status === "ready", JSON.stringify(draft));
    assert.deepEqual(draft.view.skipped, [target]);
    await commit(draft.ref);
    await fixture.erase(config);
  } else {
    assert(draft.status === "needs_decision" && !draft.documents, JSON.stringify(draft));
    assert.deepEqual(
      draft.questions.map((q) => q.path),
      [target],
    );
    const plan = await project.resolve(draft, [{ id: draft.questions[0].id, choice: "local" }]);
    assert(plan.status === "ready", JSON.stringify(plan));
    await commit(plan.ref);
  }
  assert.deepEqual((await record(fixture)).skippedPaths, [target]);
  if (gap !== "direct") {
    await publish("withdrawn", false);
    const plan = await project.plan({ ...selection, kind: gap });
    assert(plan.status === "ready", JSON.stringify(plan));
    await commit(plan.ref);
    assert.equal(await fixture.read(sibling), "withdrawn");
  }
  assert.equal(await fixture.read(target), "local");
  await publish("returned", true);
}

async function preview({ project }: Fixture, request: Request) {
  const plan = await project.plan({ ...selection, ...requests[request] });
  if (plan.status === "needs_decision") {
    assert.deepEqual(
      plan.questions.map((q) => q.path),
      [target],
    );
    return { plan, proposal: "ask" };
  }
  assert(plan.status === "ready", JSON.stringify(plan));
  const files = plan.view.components[0].files.details;
  return { plan, proposal: files.find((f) => f.path === target)?.action ?? "skip" };
}

async function proposals(fixture: Fixture) {
  const before = await fixture.snapshot();
  const result: Record<string, string> = {};
  for (const key of Object.keys(requests) as Request[])
    result[key] = (await preview(fixture, key)).proposal;
  assert.deepEqual(await fixture.snapshot(), before);
  return result;
}

type Offers = Awaited<ReturnType<typeof proposals>>;
export const skipped: Record<string, { excluded: boolean; present: Offers; missing: Offers }> = {};
for (const gap of gaps) {
  await withProject("skip during add, gap=" + gap, async (fixture) => {
    await prepare(fixture, "add", gap);
    const { skippedPaths } = await record(fixture);
    const present = await proposals(fixture);
    await fixture.erase(target);
    const missing = await proposals(fixture);
    skipped[gap] = { excluded: skippedPaths?.includes(target) === true, present, missing };
  });
}

// Compare the captured offers with two other ways of skipping a file.
// Carry the reviewed plan all the way through removal on the same checkout.
export async function replaySkipped(steps: Step[]) {
  const seen = new Set<string>();
  for (const { from, to, action } of steps) {
    if (!action.startsWith("offer(")) continue;
    const gap = gaps.find((g) => g === from.gap);
    const request = (Object.keys(requests) as Request[]).find((key) => key === to.request);
    assert(gap && request);
    for (const origin of ["policy", "update"] as const) {
      const label = `skip via ${origin}, gap=${gap}, missing=${from.missing}, ${action}`;
      assert(!seen.has(label), label);
      seen.add(label);
      await withProject(label, async (fixture) => {
        const { project, commit, read, snapshot } = fixture;
        await prepare(fixture, origin, gap);
        assert.deepEqual((await record(fixture)).skippedPaths, [target]);
        if (from.missing) await fixture.erase(target);
        const before = await snapshot();
        const { proposal, plan } = await preview(fixture, request);
        assert.equal(proposal, to.proposal);
        assert.deepEqual(await snapshot(), before);
        const choice = origin === "policy" ? "local" : "registry";
        const approved =
          plan.status === "needs_decision" && !plan.documents
            ? await project.resolve(plan, [{ id: plan.questions[0].id, choice }])
            : plan;
        assert(approved.status === "ready", JSON.stringify(approved));
        await commit(approved.ref);
        const owned = request === "overwriteAdd" || (proposal === "ask" && choice === "registry");
        const current = await record(fixture);
        assert.deepEqual(current.skippedPaths, owned ? [] : [target]);
        assert.deepEqual(
          current.files.map((file) => file.path),
          owned ? [sibling, target] : [sibling],
        );
        assert.equal(await read(sibling), "returned");
        assert.equal((await snapshot())[target], owned ? "returned" : before[target]);
        const remove = await project.plan({ kind: "remove", components: selection.components });
        assert(remove.status === "ready", JSON.stringify(remove));
        assert.deepEqual(remove.view.components[0].files, [
          { path: sibling, action: "delete" },
          { path: target, action: owned ? "delete" : "keep_skipped" },
        ]);
        await commit(remove.ref);
        const after = await snapshot();
        assert.equal(after[target], owned ? undefined : before[target]);
        assert.equal(after[sibling], undefined);
      });
    }
  }
  assert.equal(seen.size, 48);
  console.log(`  Replayed ${seen.size} skipped file histories through the Project API`);
}
