import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { LOCKFILE_NAME, type ProjectState } from "../../src/domain/models/state.js";
import { withProject } from "./project.js";

const registry = "registry.json";
const cases = ["healthy", "cycle", "missing", "foreign", "unknown", "ambiguous"] as const;
const choices = ["refresh", "exclude", "skip", "local"] as const;
type Case = (typeof cases)[number];
type Choice = (typeof choices)[number];
const item = (name: string, version: string, registryDependencies: string[] = []) => ({
  name,
  version,
  registryDependencies,
  files: [{ path: name + ".ts", target: name + ".ts", content: name + version }],
});

// Both releases are acyclic. Only retaining ui@1 introduces a path from
// app@2 to the old tokens record. An independent root can still advance
// when the user skips the whole dependency and drops its consumers.
async function observe(scenario: Case, choice: Choice) {
  return withProject(
    `closure ${scenario} ${choice}`,
    async ({ project, read, write, snapshot, apply, commit }) => {
      const initial = [
        item("app", "1"),
        item("ui", "1", ["tokens"]),
        item("tokens", "1", scenario === "cycle" ? ["app"] : []),
        item("aside", "1"),
      ];
      await write(registry, JSON.stringify({ items: initial }));
      const add = await project.plan({ kind: "add", registry, components: ["app", "ui", "aside"] });
      assert(add.status === "ready", JSON.stringify(add));
      await commit(add.ref);
      const state: ProjectState = JSON.parse(await read(LOCKFILE_NAME));
      const { components } = state;
      const tokens = components.tokens;
      components.tokens = { ...tokens, source: "./registry.json" };
      if (scenario === "missing") delete components.tokens;
      if (scenario === "foreign") components.tokens = { ...tokens, source: "other.json" };
      if (scenario === "unknown")
        components.tokens = { ...tokens, registryDependencies: undefined };
      if (scenario === "ambiguous")
        components["tokens#other"] = { ...tokens, source: undefined, files: [] };
      await write(LOCKFILE_NAME, JSON.stringify(state));
      const next = [item("app", "2", ["ui"]), item("ui", "2"), item("aside", "2")];
      await write(registry, JSON.stringify({ items: next }));
      if (choice === "skip" || choice === "local") await write("ui.ts", "local edit");
      const before = await snapshot();
      const draft = await project.plan({
        kind: "update",
        components: ["app", "aside"],
        ...(choice === "exclude" && { exclude: ["ui"] }),
      });
      let plan: Awaited<ReturnType<typeof project.resolve>> = draft;
      if (choice === "skip" || choice === "local") {
        assert(draft.status === "needs_decision", JSON.stringify(draft));
        assert.deepEqual(
          draft.questions.map((q) => q.path),
          ["ui.ts"],
        );
        plan = await project.resolve(draft, [
          { id: draft.questions[0].id, choice: choice === "skip" ? "skip-component" : "local" },
        ]);
      }
      const reviewed = isDeepStrictEqual(before, await snapshot());
      let outcome: string = plan.status;
      if (plan.status === "error") {
        const { code, message } = plan.error;
        assert.equal(code, "ValidationError", message);
        if (message.includes("app -> ui -> tokens -> app")) outcome = "cycle";
        else if (message.includes('ui requires "tokens"')) outcome = "missing";
        else if (message.includes('Cannot verify registry dependencies for "tokens"'))
          outcome = "unknown";
        else if (message.includes('Missing registry source for "tokens"')) outcome = "ambiguous";
        else throw new Error(message);
      }
      if (plan.status === "ready") outcome = (await apply(plan.ref)).status;
      const after = await snapshot();
      const result: ProjectState = JSON.parse(after[LOCKFILE_NAME]);
      const records = result.components;
      const advanced = (name: string, edges: string[]) =>
        records[name]?.version === "2" &&
        isDeepStrictEqual(records[name].registryDependencies, edges);
      const previous: ProjectState = JSON.parse(before[LOCKFILE_NAME]);
      const retained = (name: string) =>
        isDeepStrictEqual(records[name], previous.components[name]);
      const root = advanced("app", ["ui"]) && after["app.ts"] === "app2";
      const dependency =
        advanced("ui", []) && after["ui.ts"] === (choice === "local" ? "local edit" : "ui2");
      const independent = advanced("aside", []) && after["aside.ts"] === "aside2";
      const keptRoot = retained("app") && after["app.ts"] === before["app.ts"];
      const keptDependency = retained("ui") && after["ui.ts"] === before["ui.ts"];
      const preserved =
        retained("tokens") &&
        retained("tokens#other") &&
        after["tokens.ts"] === before["tokens.ts"] &&
        after[registry] === before[registry] &&
        isDeepStrictEqual(Object.keys(after), Object.keys(before)) &&
        isDeepStrictEqual(Object.keys(records).sort(), Object.keys(previous.components).sort());
      return {
        outcome,
        reviewed,
        untouched: isDeepStrictEqual(before, after),
        independent,
        root,
        dependency,
        keptRoot,
        keptDependency,
        preserved,
      };
    },
  );
}
type Result = Awaited<ReturnType<typeof observe>>;
export const closure: Record<string, Record<string, Result>> = {};
for (const scenario of cases) {
  closure[scenario] = {};
  for (const choice of choices) closure[scenario][choice] = await observe(scenario, choice);
}
