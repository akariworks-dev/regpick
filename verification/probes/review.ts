import assert from "node:assert/strict";
import { LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import type { Step } from "../check.js";
import { type Fixture, withProject } from "./project.js";

const origins = ["add", "update", "installed"] as const;
type Origin = (typeof origins)[number];
const selection = { registry: "./registry.json", components: ["card", "other"] };
const paths = ["left.ts", "right.ts"];

function item(name: string, registryDependencies: string[] = [], content = name) {
  const targets = name === "part" ? paths : [name + ".ts"];
  return {
    name,
    registryDependencies,
    files: targets.map((path) => ({ path, target: path, content })),
  };
}

async function prepare({ project, write, commit }: Fixture, origin: Origin, nested = false) {
  const publish = (...items: unknown[]) => write(selection.registry, JSON.stringify({ items }));
  if (origin !== "add") {
    await publish(
      item("card", origin === "installed" ? ["part"] : [], "before"),
      item("other", [], "before"),
      item("part", [], "before"),
    );
    const add = await project.plan({ ...selection, kind: "add" });
    assert(add.status === "ready", JSON.stringify(add));
    await commit(add.ref);
  }
  const targets = nested ? [...paths, "extra.ts"] : paths;
  for (const path of targets) await write(path, "mine");
  await publish(
    item("card", ["part"]),
    item("other", ["shared"]),
    item("shared"),
    item("part", ["extra", "shared"]),
    { name: "extra", files: nested ? item("extra").files : [], dependencies: ["extras@1"] },
  );
  const draft = await project.plan({ ...selection, kind: origin === "add" ? "add" : "update" });
  assert(draft.status === "needs_decision", JSON.stringify(draft));
  assert.deepEqual(
    draft.questions.map((q) => q.path),
    targets,
  );
  return draft;
}

// Capture the proposed scope for each batch of answers without applying it.
async function offers(fixture: Fixture, origin: Origin) {
  const draft = await prepare(fixture, origin);
  const [left, right] = draft.questions;
  type Choice = "local" | "registry";
  async function resolve(first: Choice, second: Choice) {
    const ids = [left.id, right.id];
    return first === second
      ? fixture.project.resolve(draft, [{ ids, choice: first }])
      : fixture.project.resolve(draft, [
          { id: left.id, choice: first },
          { id: right.id, choice: second },
        ]);
  }
  function scope(plan: Awaited<ReturnType<typeof resolve>>) {
    if (plan.status !== "ready")
      return { part: false, card: false, extra: false, requested: false, shared: false };
    const names = plan.view.components.map((c) => c.name);
    return {
      part: names.includes("part"),
      card: names.includes("card"),
      extra: names.includes("extra"),
      requested: plan.view.packages.dependencies.includes("extras@1"),
      shared: names.includes("shared") && names.includes("other"),
    };
  }
  const skip = await fixture.project.resolve(draft, [{ id: left.id, choice: "skip-component" }]);
  const nested = await withNestedGroup(origin);
  return {
    forward: scope(nested.forward),
    reverse: scope(nested.reverse),
    skip: scope(skip),
    neither: scope(await resolve("local", "local")),
    left: scope(await resolve("registry", "local")),
    right: scope(await resolve("local", "registry")),
    both: scope(await resolve("registry", "registry")),
  };
}

async function withNestedGroup(origin: Origin) {
  return withProject("group " + origin, async (fixture) => {
    const draft = await prepare(fixture, origin, true);
    const ids = draft.questions.map((q) => q.id);
    return {
      forward: await fixture.project.resolve(draft, [{ ids, choice: "local" }]),
      reverse: await fixture.project.resolve(draft, [{ ids: ids.toReversed(), choice: "local" }]),
    };
  });
}

export const review: Record<string, Awaited<ReturnType<typeof offers>>> = {};
for (const origin of origins) {
  await withProject("review " + origin, async (fixture) => {
    review[origin] = await offers(fixture, origin);
  });
}

// Replay individual decisions in both file orders. A late skip must discard
// an earlier overwrite. Groups must leave a replayable reference even when
// the first answer makes the remaining questions irrelevant.
export async function replayReview(steps: Step[]) {
  const seen = new Set<string>();
  for (const { from, to } of steps) {
    const grouped = from.group !== to.group;
    if (!to.shared || (!grouped && from.left === to.left && from.right === to.right)) continue;
    const origin = origins.find((key) => key === to.origin);
    assert(origin);
    const last = from.left === to.left ? "right" : "left";
    const first = last === "left" ? "right" : "left";
    const order = grouped ? [] : from[first] === "none" ? [last] : [first, last];
    const label =
      origin +
      " " +
      (grouped ? "group " + to.group : order.map((file) => file + "=" + to[file]).join(", "));
    assert(!seen.has(label), label);
    seen.add(label);
    await withProject(label, async (fixture) => {
      const { project, snapshot, commit } = fixture;
      const draft = await prepare(fixture, origin, grouped);
      const before = await snapshot();
      let plan: Awaited<ReturnType<typeof project.resolve>> = draft;
      if (grouped) {
        const ids = draft.questions.map((q) => q.id);
        if (to.group === "reverse") ids.reverse();
        plan = await project.resolve(draft, [{ ids, choice: "local" }]);
      }
      for (const file of order) {
        assert(plan.status === "needs_decision", JSON.stringify(plan));
        const id: string | undefined = plan.questions.find((q) => q.path === file + ".ts")?.id;
        const choice = to[file] === "skip" ? "skip-component" : to[file];
        assert(id && (choice === "local" || choice === "registry" || choice === "skip-component"));
        plan = await project.resolve(plan, [{ id, choice }]);
      }
      assert(plan.status === "ready", JSON.stringify(plan));
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual(plan.view.packages.dependencies, to.requested ? ["extras@1"] : []);
      await commit(plan.ref);
      const after = await snapshot();
      const { components }: ProjectState = JSON.parse(after[LOCKFILE_NAME]);
      const prior: ProjectState = JSON.parse(before[LOCKFILE_NAME] ?? '{"components":{}}');
      assert.equal(after["shared.ts"], "shared");
      assert.equal(after["other.ts"], "other");
      if (grouped) assert.equal(after["extra.ts"], "mine");
      assert.equal(after["card.ts"], to.card ? "card" : before["card.ts"]);
      assert.equal(Object.hasOwn(components, "extra"), to.extra);
      if (!to.card) assert.deepEqual(components.card, prior.components.card);
      if (!to.part) assert.deepEqual(components.part, prior.components.part);
      const taken = paths.filter(
        (_, i) => to.part && (i === 0 ? to.left : to.right) === "registry",
      );
      for (const path of paths) assert.equal(after[path], taken.includes(path) ? "part" : "mine");
      if (to.part) {
        const owned = origin === "installed" ? paths : taken;
        assert.deepEqual(
          components.part.files.map((file) => file.path),
          owned,
        );
        assert.deepEqual(
          components.part.skippedPaths,
          paths.filter((path) => !owned.includes(path)),
        );
      }
    });
  }
  assert.equal(seen.size, 48);
  console.log(`  Replayed ${seen.size} file decision histories through the Project API`);
}
