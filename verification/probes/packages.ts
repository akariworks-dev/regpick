import assert from "node:assert/strict";
import satisfies from "semver/functions/satisfies.js";
import type { AddPlan } from "../../src/config.js";
import { LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import type { State, Step } from "../check.js";
import { type Fixture, withProject } from "./project.js";

const registry = "./registry.json";
const owners = ["a", "b", "c"] as const;
const specs = { a: "shared@1 || 2", b: "shared@2 || 3", c: "shared@1 || 3" };
const manifests = {
  empty: {},
  one: { dependencies: { shared: "2.0.0" }, optionalDependencies: { shared: "1.0.0" } },
  two: { optionalDependencies: { shared: "2.0.0" }, dependencies: { shared: "1.0.0" } },
  three: { dependencies: { shared: "3.0.0" } },
};
type Plan = { outcome: "blocked" | "keep" | "dev" | "runtime"; majors: string };

async function prepare({ write }: Fixture, manifest: string) {
  const items = owners.map((name) => ({
    name,
    [name === "b" ? "dependencies" : "devDependencies"]: [specs[name]],
    files: [{ path: name + ".ts", target: name + ".ts", content: name }],
  }));
  await write(registry, JSON.stringify({ items }));
  await write("package.json", manifest);
}

function decision(plan: AddPlan, names: string[]): Plan {
  if (plan.status === "error") {
    const { code, details } = plan.error;
    assert.equal(code, "ValidationError");
    assert(details && "conflicts" in details, JSON.stringify(plan));
    assert.equal(details.conflicts.length, 1);
    const [conflict] = details.conflicts;
    assert.equal(conflict.package, "shared");
    assert.equal(conflict.reason, "incompatible");
    assert.deepEqual(conflict.requirements.map((r) => r.component).sort(), names);
    return { outcome: "blocked", majors: "" };
  }
  assert(plan.status === "ready", JSON.stringify(plan));
  const { dependencies, devDependencies } = plan.view.packages;
  const requests = [...dependencies, ...devDependencies];
  if (!requests.length) {
    assert.deepEqual(plan.execution, { kind: "none", commands: [] });
    return { outcome: "keep", majors: "" };
  }
  assert.deepEqual(plan.execution, { kind: "offline", commands: [] });
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^shared@/);
  const range = requests[0].slice("shared@".length);
  return {
    outcome: dependencies.length ? "runtime" : "dev",
    majors: [0, 1, 2, 3, 4].filter((v) => satisfies(v + ".2.3", range)).join(""),
  };
}

// Read the SDK's single-batch previews before exploration. Only the finite
// outcomes and sampled range membership enter the compiler.
export const packages: Record<string, Record<string, Plan>> = {};
for (const [key, manifest] of Object.entries(manifests)) {
  const batch: Record<string, Plan> = {};
  await withProject("package batch " + key, async (fixture) => {
    await prepare(fixture, JSON.stringify(manifest));
    const before = await fixture.snapshot();
    for (const selection of ["a", "b", "c", "ab", "ac", "bc", "abc"]) {
      const components = selection.split("");
      const plan = await fixture.project.plan({ kind: "add", registry, components });
      batch[selection] = decision(plan, components);
    }
    assert.deepEqual(await fixture.snapshot(), before);
  });
  packages[key] = batch;
}

function installed(state: State) {
  return owners.filter((name) => state[name] === true);
}

async function replay(
  fixture: Fixture,
  manifest: string,
  { from, to, action }: Step,
  name: string,
) {
  const { project, write, snapshot, apply, commit } = fixture;
  const existing = installed(from);
  const before = await snapshot();
  assert.equal(before["package.json"], manifest);
  if (action.startsWith("add(")) {
    const plan = await project.plan({ kind: "add", registry, components: [name] });
    const result = decision(plan, [...existing, name].sort());
    assert.deepEqual(result, { outcome: to.outcome, majors: to.majors });
    assert.deepEqual(await snapshot(), before);
    if (plan.status === "error") {
      assert.deepEqual(installed(to), existing);
      return;
    }
    assert(plan.status === "ready");
    // A changed manifest invalidates the plan even if its parsed declarations match.
    await write("package.json", manifest + "\n");
    assert.deepEqual(await apply(plan.ref), { status: "stale" });
    assert.deepEqual(await snapshot(), { ...before, "package.json": manifest + "\n" });
    await write("package.json", manifest);
    await commit(plan.ref);
  } else {
    const plan = await project.plan({ kind: "remove", components: [name] });
    assert(plan.status === "ready", JSON.stringify(plan));
    assert.deepEqual(plan.execution, { kind: "none", commands: [] });
    await commit(plan.ref);
  }
  const after = await snapshot();
  const expected = installed(to);
  assert.deepEqual(
    Object.keys(after),
    ["package.json", "registry.json", LOCKFILE_NAME, ...expected.map((k) => k + ".ts")].sort(),
  );
  assert.equal(after["package.json"], manifest);
  assert.equal(after["registry.json"], before["registry.json"]);
  const { components }: ProjectState = JSON.parse(after[LOCKFILE_NAME]);
  assert.deepEqual(Object.keys(components).sort(), expected);
  for (const owner of expected) {
    assert.equal(after[owner + ".ts"], owner);
    assert.deepEqual(components[owner].dependencies, owner === "b" ? [specs[owner]] : []);
    assert.deepEqual(components[owner].devDependencies, owner === "b" ? [] : [specs[owner]]);
  }
}

// Visit each installed set once per manifest. Return via actual removals
// so a rejected addition can succeed after a competing owner is released.
export async function replayPackages(steps: Step[]) {
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(manifests)) {
    const initial = steps.find((s) => s.from.manifest === "unset" && s.to.manifest === key);
    assert(initial, "Missing configuration " + key);
    let state = initial.to;
    const visited = new Set<string>();
    const manifest = JSON.stringify(value);
    await withProject("packages " + key, async (fixture) => {
      await prepare(fixture, manifest);
      async function move(kind: "add" | "remove", name: string) {
        const action = `${kind}("${name}")`;
        const label = `${key} [${installed(state)}] ${action}`;
        const edges = steps.filter((s) => s.from === state && s.action === action);
        assert.equal(edges.length, 1, "Missing or ambiguous step " + label);
        assert(!seen.has(label), "Duplicate step " + label);
        seen.add(label);
        try {
          await replay(fixture, manifest, edges[0], name);
        } catch (cause) {
          throw new Error("Package transition " + label, { cause });
        }
        state = edges[0].to;
      }
      async function visit() {
        const existing = installed(state);
        const selection = existing.join("");
        if (visited.has(selection)) return;
        visited.add(selection);
        for (const name of owners) {
          if (existing.includes(name)) continue;
          await move("add", name);
          if (state.outcome !== "blocked") {
            await visit();
            await move("remove", name);
          }
          assert.deepEqual(installed(state), existing);
        }
      }
      await visit();
    });
  }
  // Seven valid subsets with no declaration and four for each pinned major.
  assert.equal(seen.size, (7 + 3 * 4) * 3);
  console.log(`  Replayed ${seen.size} package transitions through the Project API`);
}
