import { decode, install, planInput, previewRequest } from "../../src/application/contract.js";
import type { ProjectContext } from "../../src/application/context.js";
import { ValidationError } from "../../src/core/errors.js";
import { query, type ReadCommand } from "../../src/interfaces/project/intent.js";
import type { RegpickResponse } from "../../src/sdk/client.js";
import type { ConflictReview, ProjectPlan } from "../../src/sdk/project.js";
import { request } from "./transport.js";

export function runQuery<C extends ReadCommand>(
  context: ProjectContext,
  command: C,
  input?: unknown,
) {
  return request<RegpickResponse<C>>(context, () => {
    const intent = query(context, command, input);
    const options = Object.fromEntries(
      Object.entries(intent.flags).filter(
        ([key]) => !["json", "cwd", "offline", "dryRun"].includes(key),
      ),
    );
    return {
      method: "query",
      input: { command, source: "source" in intent ? intent.source : undefined, options },
    };
  });
}

export function readPlan(context: ProjectContext, input: unknown): Promise<ProjectPlan> {
  return request<ProjectPlan>(context, () => {
    const plan = decode(planInput, input);
    if ("request" in plan) return { method: "plan", input: plan };
    // Presentation may be large, cyclic or untrusted. Only forward the
    // declarative replay data and the answers selected by the caller.
    const { request, answers } = plan.draft.replay;
    const resume = { draftId: plan.draft.draftId, answers: plan.answers };
    return { method: "plan", input: { request, answers, resume, display: plan.display } };
  });
}

export function readConflicts(context: ProjectContext, input: unknown) {
  return request<ConflictReview>(context, () => ({
    method: "conflicts",
    input: decode(install, input),
  }));
}

export function readUpdatePreview(
  context: ProjectContext,
  input: unknown,
  candidateRequired = false,
) {
  return request<RegpickResponse<"update">>(context, () => {
    const options = decode(previewRequest, input);
    if ((candidateRequired && !options.candidate) || (options.candidate && !options.registry))
      throw new ValidationError({ message: "A candidate and registry are required." });
    return { method: "query", input: { command: "update", options } };
  });
}
