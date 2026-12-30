import assert from "node:assert/strict";
import { openProject } from "./sdk.js";
import { withProject } from "./project.js";

const markers = {
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml",
  bun: "bun.lock",
  binary: "bun.lockb",
  team: "team.lock",
};
const registry = "registry.json";
const file = (target: string, content = "{}") => ({ path: target, target, content });
const plugin = `import path from "node:path";
export default { plugins: [{
  type: "package-manager", apiVersion: 1, version: "1", name: "team",
  detect: (cwd, fs) => fs.existsSync(path.join(cwd,"team.lock")),
  buildInstallCommands: deps => [{command:"team",args:deps}]
}] };`;

// Planning only. All registries are local and no manager runs. Every case
// includes a new package.json and a second component offering a lockfile.
export const managers: Record<string, Record<string, Record<string, string>>> = {};
for (const mode of ["auto", "existing", "explicit", "offline", "satisfied"]) {
  const cases: Record<string, Record<string, string>> = {};
  await withProject("manager " + mode, async ({ cwd, write, snapshot, erase }) => {
    const project = openProject({ cwd, offline: mode === "offline" });
    if (mode === "existing") await write("package-lock.json", "{}");
    if (mode === "explicit")
      await write("regpick.config.json", '{"install":{"packageManager":"pnpm"}}');
    else await write("regpick.config.mjs", plugin);
    const declared = mode === "satisfied" ? '{"dependencies":{"shared":"1"}}' : "{}";
    const app = {
      name: "app",
      dependencies: ["shared@1"],
      files: [file("package.json", declared)],
    };
    for (const [marker, name] of Object.entries(markers)) {
      cases[marker] = {};
      for (const placement of ["root", "nested", "skipped"]) {
        const path = placement === "nested" ? "tools/" + name : name;
        const tool = { name: "tool", files: [file(path), file("tool.ts", "new")] };
        await write(registry, JSON.stringify({ items: [app, tool] }));
        if (placement === "skipped") await write("tool.ts", "local");
        const before = await snapshot();
        const draft = await project.plan({ kind: "add", registry, components: ["app", "tool"] });
        const finish = async () => {
          if (placement !== "skipped") return draft;
          assert(draft.status === "needs_decision" && !draft.documents, JSON.stringify(draft));
          return project.resolve(draft, [{ id: draft.questions[0].id, choice: "skip-component" }]);
        };
        const plan = await finish();
        assert(plan.status === "ready", JSON.stringify(plan));
        assert.deepEqual(await snapshot(), before);
        const execution = plan.execution;
        if (execution.kind === "install") {
          assert.equal(execution.commands.length, 1);
          assert.equal(execution.commands[0].command, execution.manager);
          assert.equal(execution.commands[0].args.at(-1), "shared@1");
        } else assert.deepEqual(execution.commands, []);
        cases[marker][placement] =
          execution.kind === "install" ? execution.manager : execution.kind;
        if (placement === "skipped") await erase("tool.ts");
      }
    }
  });
  managers[mode] = cases;
}
