import assert from "node:assert/strict";
import { LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import type { State, Step } from "../check.js";
import { ownership } from "./ownership.js";
import { withProject, type Fixture } from "./project.js";

type Resolution = { conflict: State; answer: "local" | "registry"; resolved: State };
type ReleasePath = {
  shared: State;
  first: State;
  survivor: State;
  review?: Resolution;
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
  function* reviews(conflict: State) {
    if (conflict.local === "clean") return;
    for (const answer of ["local", "registry"] as const) {
      const resolved = next(conflict, `resolve("${answer}")`);
      // The final bytes match upstream in both paths. Only one was written
      // by Regpick. A manual restoration must survive the final removal.
      const clean = answer === "local" ? next(resolved, 'change("clean")') : resolved;
      yield { review: { conflict, answer, resolved }, clean };
    }
  }
  for (const { to: shared } of steps.filter((s) => s.action.startsWith("share("))) {
    for (const first of edits(shared)) {
      const survivor = next(first, "release");
      for (const last of edits(survivor)) {
        yield { shared, first, survivor, last, end: next(last, "release") };
        if (first !== shared) continue;
        for (const { review, clean } of reviews(last))
          yield { shared, first, survivor, review, last: clean, end: next(clean, "release") };
      }
      for (const { review, clean } of reviews(first)) {
        const remaining = next(clean, "release");
        yield {
          shared,
          first: clean,
          survivor: remaining,
          review,
          last: remaining,
          end: next(remaining, "release"),
        };
      }
    }
  }
}

async function replay(
  { project, write, snapshot, apply, commit }: Fixture,
  { shared, first, survivor, review, last, end }: ReleasePath,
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

  let base = 8;
  async function prepare(from: State, to: State) {
    if (!review || review.conflict.owners !== from.owners) {
      if (from !== to) await write(file, document(to.local, base));
      return;
    }
    const { conflict, answer, resolved } = review;
    const owners = names.slice(0, Number(from.owners));
    await write(file, document(conflict.local));
    base = 10;
    await publish(base);
    const before = await snapshot();
    const draft = await project.plan({
      kind: "update",
      registry,
      components: owners,
      reviewDocuments: true,
    });
    assert(draft.status === "needs_decision", JSON.stringify(draft));
    assert.equal(draft.documents?.length, 1);
    const plan = await project.resolve(draft, [{ id: draft.documents[0].id, choice: answer }]);
    assert(plan.status === "ready", JSON.stringify(plan));
    const action =
      answer === "local" ? "keep_modified" : conflict.local === "missing" ? "create" : "replace";
    assert.deepEqual(plan.view[key], [{ ...target, action, owners }]);
    assert.deepEqual(await snapshot(), before);
    // Whitespace outside the chosen member also invalidates this exact review.
    await write(file, before[file] + "\n");
    const changed = await snapshot();
    assert.deepEqual(await apply(plan.ref), { status: "stale" });
    assert.deepEqual(await snapshot(), changed);
    await write(file, before[file]);
    await commit(plan.ref);
    await check(resolved, base);
    if (answer === "local") await write(file, document(to.local, base));
  }

  await prepare(shared, first);
  const competing = await project.plan({ kind: "remove", components: ["a"] });
  assert(competing.status === "ready", JSON.stringify(competing));
  await remove("b", first, survivor);
  await check(survivor, base);
  const before = await snapshot();
  assert.equal((await apply(competing.ref)).status, "stale");
  assert.deepEqual(await snapshot(), before);

  await prepare(survivor, last);
  await remove("a", last, end);
  await check(end, base);
}

export async function replayReleases(steps: Step[]) {
  const histories = new Set<string>();
  for (const path of paths(steps)) {
    const { resource, projectOwned } = path.shared;
    const { review } = path;
    const history = review
      ? [`owners=${review.conflict.owners}`, review.conflict.local, review.answer, "clean"]
      : [path.first.local, path.last.local];
    const label = `${resource} (projectOwned=${projectOwned}): ${history.join(" → ")}`;
    assert(!histories.has(label), `Duplicate release path: ${label}`);
    histories.add(label);
    await withProject(label, (fixture) => replay(fixture, path));
  }
  assert.equal(histories.size, 112, "Expected 64 two-owner paths and 48 conflict resolutions");
  console.log(`  Replayed ${histories.size} shared member paths through the Project API`);
}
