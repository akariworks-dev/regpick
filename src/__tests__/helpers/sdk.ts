import { expect } from "vitest";
import { openProject, type ProjectReference, type ProjectPlan } from "@/config.js";
import { openWriter } from "@/write.js";
import type { useProject } from "./project.js";

function isReady<T extends ProjectPlan>(plan: T): plan is Extract<T, { status: "ready" }> {
  return plan.status === "ready";
}
export function ready<T extends ProjectPlan>(plan: T) {
  if (!isReady(plan)) throw new Error(JSON.stringify(plan));
  return plan;
}

export function offlineProject(workspace: ReturnType<typeof useProject>, registry: string) {
  const options = () => ({ cwd: workspace.cwd, offline: true });
  const plan = (kind: "add" | "remove" | "track" | "update", ...components: string[]) =>
    openProject(options()).plan({ kind, registry, components }, { diff: true });
  const apply = (ref: ProjectReference) =>
    openWriter(options()).apply(ref, { project: true, packages: "deny" });
  async function commit(...args: Parameters<typeof plan>) {
    const { ref, view } = ready(await plan(...args));
    const result = await apply(ref);
    expect(result, JSON.stringify(result)).toMatchObject({ status: "applied" });
    return view;
  }
  return { options, plan, apply, commit };
}
