import assert from "node:assert/strict";
import { LOCKFILE_NAME } from "../../src/domain/models/state.js";
import type { Step } from "../check.js";
import { type Fixture, withProject } from "./project.js";

const versions = ["empty", "one", "two"] as const;
const choices = ["create", "local", "registry", "update", "merge", "retained"] as const;
type Version = (typeof versions)[number];
type Choice = (typeof choices)[number];
const registry = "registry.json";
const manifest = "package.json";
const components = ["setup"];
const requirement = ["shared@1"];
const file = (path: string, content: string) => ({ path, target: path, content });
const consumer = { name: "card", dependencies: requirement, files: [file("card.ts", "card")] };

function content(version: Version, revision: string) {
  const declaration = version === "empty" ? {} : { shared: version === "one" ? "1" : "2" };
  return `{
  "description": "${revision}",
  "private": true,
  "dependencies": ${JSON.stringify(declaration)}
}
`;
}

async function setup(fixture: Fixture, version: Version, retain: boolean) {
  const { write, project, commit } = fixture;
  const item = {
    name: "setup",
    files: [file(manifest, content(version, "old")), file("setup.ts", "setup")],
  };
  await write(registry, JSON.stringify({ items: [item, consumer] }));
  for (const names of retain ? [components, ["card"]] : [components]) {
    const plan = await project.plan({ kind: "add", registry, components: names, saveBase: true });
    assert(plan.status === "ready", JSON.stringify(plan));
    await commit(plan.ref);
  }
}

// A registry update changes the description. In a merge the user also
// changes a separate declaration, so the resulting bytes can differ from both inputs.
async function observe(
  fixture: Fixture,
  before: Version,
  incoming: Version,
  choice: Choice,
  apply: boolean,
) {
  const { project, write, read, commit, snapshot } = fixture;
  const update = choice === "update" || choice === "merge" || choice === "retained";
  if (update) await setup(fixture, choice === "merge" ? incoming : before, choice === "retained");
  if (choice !== "create") await write(manifest, content(before, "old"));
  const item = {
    name: "setup",
    dependencies: choice === "retained" ? [] : requirement,
    files: [file(manifest, content(incoming, "new")), file("setup.ts", "setup")],
  };
  await write(registry, JSON.stringify({ items: [item, consumer] }));
  const initial = await snapshot();
  const draft = update
    ? await project.plan({ kind: "update", components, merge: choice === "merge" })
    : await project.plan({ kind: "add", registry, components });
  const resolve = async () => {
    if (choice !== "local" && choice !== "registry") return draft;
    assert(draft.status === "needs_decision", JSON.stringify(draft));
    assert.deepEqual(
      draft.questions.map((q) => q.path),
      [manifest],
    );
    return project.resolve(draft, [{ id: draft.questions[0].id, choice }]);
  };
  const plan = await resolve();
  assert.deepEqual(await snapshot(), initial);
  if (plan.status === "error") {
    assert.equal(plan.error.code, "ValidationError");
    assert.match(plan.error.message, /shared/i);
    return "block";
  }
  assert(plan.status === "ready", JSON.stringify(plan));
  const { dependencies, devDependencies } = plan.view.packages;
  assert.deepEqual(devDependencies, []);
  if (dependencies.length) assert.deepEqual(dependencies, requirement);
  assert.equal(plan.execution.kind, dependencies.length ? "offline" : "none");
  if (apply) {
    await commit(plan.ref);
    const effective = choice === "local" || choice === "merge" ? before : incoming;
    assert.equal(await read(manifest), content(effective, choice === "local" ? "old" : "new"));
    assert.equal(await read("setup.ts"), "setup");
    const lock = JSON.parse(await read(LOCKFILE_NAME));
    assert.equal(!!lock.components.card, choice === "retained");
  }
  return dependencies.length ? "install" : "accept";
}

async function removal(fixture: Fixture, together: boolean, apply: boolean) {
  await setup(fixture, "one", true);
  const initial = await fixture.snapshot();
  const plan = await fixture.project.plan({
    kind: "remove",
    components: together ? ["setup", "card"] : components,
  });
  assert.deepEqual(await fixture.snapshot(), initial);
  if (plan.status === "error") {
    assert.equal(plan.error.code, "ValidationError");
    assert.match(plan.error.message, /shared/i);
    return "block";
  }
  assert(plan.status === "ready", JSON.stringify(plan));
  if (apply) {
    await fixture.commit(plan.ref);
    const files = await fixture.snapshot();
    assert(!(manifest in files));
    assert.equal("card.ts" in files, !together);
  }
  return "accept";
}

export const manifests: Record<string, Record<string, Record<string, string>>> = {};
for (const before of versions) {
  manifests[before] = {};
  for (const incoming of versions) {
    const plans: Record<string, string> = {};
    for (const choice of choices) {
      if (
        (choice === "create" && before !== "empty") ||
        (choice === "retained" && before !== "one")
      )
        continue;
      plans[choice] = await withProject(`manifest ${before} ${incoming} ${choice}`, (fixture) =>
        observe(fixture, before, incoming, choice, false),
      );
    }
    manifests[before][incoming] = plans;
  }
}
manifests.one.none = {
  alone: await withProject("remove manifest", (fixture) => removal(fixture, false, false)),
  together: await withProject("remove both", (fixture) => removal(fixture, true, false)),
};

export async function replayManifests(steps: Step[]) {
  let total = 0;
  for (const { from, to } of steps) {
    if (from.choice !== "none" || to.choice === "none") continue;
    const label = `manifest ${from.before} ${from.incoming} ${to.choice}`;
    const result = await withProject(label, async (fixture) => {
      if (to.choice === "alone" || to.choice === "together")
        return removal(fixture, to.choice === "together", true);
      const before = versions.find((v) => v === from.before);
      const incoming = versions.find((v) => v === from.incoming);
      const choice = choices.find((c) => c === to.choice);
      assert(before && incoming && choice);
      return observe(fixture, before, incoming, choice, true);
    });
    assert.equal(result, to.result, label);
    total++;
  }
  assert.equal(total, 44);
  console.log(`  Replayed ${total} project manifest decisions through the Project API`);
}
