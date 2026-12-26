import assert from "node:assert/strict";
import { LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import type { State, Step } from "../check.js";
import { ownership } from "./ownership.js";
import { withProject, type Fixture } from "./project.js";

type ReleasePath = {
  shared: State;
  first: State;
  survivor: State;
  kept?: State;
  last: State;
  end: State;
};

// Follow actual edges, including the case where the user leaves a document alone.
function* paths(steps: Step[]): Generator<ReleasePath> {
  function next(state: State, action: string) {
    const edges = steps.filter((s) => s.from === state && s.action === action);
    assert.equal(edges.length, 1, `Expected one ${action} from ${JSON.stringify(state)}`);
    return edges[0].to;
  }
  function edits(state: State) {
    const states = new Set([state]);
    for (const edge of steps)
      if (edge.from === state && edge.action.startsWith("change(")) states.add(edge.to);
    assert.deepEqual([...states].map((s) => s.local).sort(), [
      "clean",
      "edited",
      "formatted",
      "missing",
    ]);
    return states;
  }
  for (const { to: shared } of steps.filter((s) => s.action.startsWith("share("))) {
    for (const first of edits(shared)) {
      const survivor = next(first, "release");
      for (const last of edits(survivor)) {
        yield { shared, first, survivor, last, end: next(last, "release") };
        // After local conflict resolution the bytes can match the new upstream
        // value again. Removing the last owner must still preserve them.
        if (first.managed && first.local === "clean" && last.local === "edited") {
          const kept = next(last, "keepLocal");
          const restored = next(kept, 'change("clean")');
          yield { shared, first, survivor, kept, last: restored, end: next(restored, "release") };
        }
      }
    }
  }
}

async function replay(
  { project, write, snapshot, apply, commit }: Fixture,
  { shared, first, survivor, kept, last, end }: ReleasePath,
) {
  const { resource } = shared;
  assert(resource === "css" || resource === "json");
  const css = resource === "css";
  const policy = ownership[resource];
  const file = css ? "ui.css" : "ui.json";
  const key = css ? "cssVariables" : "jsonProperties";
  const target = css
    ? { path: file, selector: ":root", name: "--gap" }
    : { path: file, pointer: "/gap" };
  const registry = "./registry.json";
  const names = ["a", "b"];
  const publish = (value: number) =>
    write(
      registry,
      JSON.stringify({
        items: names.map((name) => ({ name, files: [], resources: [{ kind: "test:gap", value }] })),
      }),
    );
  function document(local: State["local"], base = 8) {
    const value = local === "edited" ? 9 : base;
    const present = local !== "missing";
    if (css) {
      const gap = local === "formatted" ? "--gap:8px;" : `--gap: ${value}px;`;
      return ":root {\n" + (present ? "  " + gap + "\n" : "") + "  --local: 1;\n}\n";
    }
    const gap = local === "formatted" ? "8.0" : String(value);
    return '{\n  "local": 1' + (present ? ',\n  "gap": ' + gap : "") + "\n}\n";
  }
  async function check(state: State, base = 8) {
    const files = await snapshot();
    assert.deepEqual(
      Object.keys(files),
      [file, "regpick.config.mjs", "registry.json", LOCKFILE_NAME].sort(),
    );
    assert.equal(files[file], document(state.deleted ? "missing" : state.local, base));
    const { components }: ProjectState = JSON.parse(files[LOCKFILE_NAME]);
    assert.deepEqual(Object.keys(components).sort(), names.slice(0, Number(state.owners)));
    for (const record of Object.values(components))
      assert.deepEqual(record[key], [
        { ...target, value: css ? base + "px" : base, managed: state.managed },
      ]);
  }
  async function remove(name: string, from: State, to: State) {
    const before = await snapshot();
    const plan = await project.plan({ kind: "remove", components: [name] });
    assert(plan.status === "ready", JSON.stringify(plan));
    assert.deepEqual(await snapshot(), before);
    const { local } = from;
    assert(local === "clean" || local === "edited" || local === "formatted" || local === "missing");
    const decisions = policy[from.managed ? "managed" : "unmanaged"];
    const { action } = decisions[from.owners === 2 ? "shared" : "last"][local];
    assert.deepEqual(plan.view[key], [
      { ...target, action, owners: names.slice(0, Number(to.owners)) },
    ]);
    await commit(plan.ref);
  }

  // Use an offline resource definition so both document types go through
  // add, review and remove without a build or a hand-written lockfile.
  await write(
    "regpick.config.mjs",
    `export default {
    install: { cssTargets: ["ui.css"], jsonTargets: ["ui.json"] },
    plugins: [{ type: "resource", apiVersion: 2, name: "test:gap", version: "1",
      resolve({value}) { return [{ ...${JSON.stringify(target)},
        kind: "${css ? "css-variable" : "json-property"}", value: ${css ? 'value + "px"' : "value"} }]; }
    }]
  };`,
  );
  await publish(8);
  await write(file, document(shared.projectOwned ? "clean" : "missing"));
  const add = await project.plan({ kind: "add", registry, components: names });
  assert(add.status === "ready", JSON.stringify(add));
  assert.deepEqual(add.view[key], [
    { ...target, action: shared.projectOwned ? "keep_existing" : "create", owners: names },
  ]);
  await commit(add.ref);
  await check(shared);

  if (first !== shared) await write(file, document(first.local));
  const competing = await project.plan({ kind: "remove", components: ["a"] });
  assert(competing.status === "ready", JSON.stringify(competing));
  await remove("b", first, survivor);
  await check(survivor);
  const before = await snapshot();
  assert.equal((await apply(competing.ref)).status, "stale");
  assert.deepEqual(await snapshot(), before);

  if (kept) {
    await write(file, document("edited"));
    await publish(10);
    const draft = await project.plan({
      kind: "update",
      registry,
      components: ["a"],
      reviewDocuments: true,
    });
    assert(draft.status === "needs_decision", JSON.stringify(draft));
    assert.equal(draft.documents?.length, 1);
    const plan = await project.resolve(draft, [{ id: draft.documents[0].id, choice: "local" }]);
    assert(plan.status === "ready", JSON.stringify(plan));
    assert.deepEqual(plan.view[key], [{ ...target, action: "keep_modified", owners: ["a"] }]);
    await commit(plan.ref);
    await check(kept, 10);
  }
  const base = kept ? 10 : 8;
  if (last !== survivor || kept) await write(file, document(last.local, base));
  await remove("a", last, end);
  await check(end, base);
}

export async function replayReleases(steps: Step[]) {
  let count = 0;
  for (const path of paths(steps)) {
    const { resource, projectOwned } = path.shared;
    const history = [
      path.first.local,
      ...(path.kept ? ["edited", "keepLocal"] : []),
      path.last.local,
    ];
    const label = `${resource} (projectOwned=${projectOwned}): ${history.join(" → ")}`;
    await withProject(label, (fixture) => replay(fixture, path));
    count++;
  }
  assert.equal(count, 66, "Expected 64 two-owner paths and two local conflict resolutions");
  console.log(`  Replayed ${count} shared member paths through the Project API`);
}
