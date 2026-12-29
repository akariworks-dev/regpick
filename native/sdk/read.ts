import { decode, install, planInput, previewRequest } from "../../src/application/contract.js";
import type { ProjectContext } from "../../src/application/context.js";
import {
  add,
  inspection,
  name,
  parse,
  removal,
  tracking,
  validation,
} from "../../src/interfaces/project/inputs.js";
import type { ReadCommand } from "../../src/interfaces/project/intent.js";
import type { RegpickResponse } from "../../src/sdk/client.js";
import type { ConflictReview, ProjectPlan } from "../../src/sdk/project.js";
import { request } from "./transport.js";

// Validate JS values before JSON serialization could coerce or omit them.
// Command semantics and defaults belong to the project engine.
function queryOptions(command: ReadCommand, input: unknown) {
  switch (command) {
    case "status":
      return {};
    case "doctor":
      return parse(inspection, input);
    case "list":
      return { source: input === undefined ? undefined : parse(name, input) };
    case "validate": {
      const { registry, options } = parse(validation, input);
      return { source: registry, ...options };
    }
    case "add":
      return parse(add, input);
    case "track":
      return parse(tracking, input);
    case "remove":
      return parse(removal, input);
  }
}

export function runQuery<C extends ReadCommand>(
  context: ProjectContext,
  command: C,
  input?: unknown,
) {
  return request<RegpickResponse<C>>(context, () => ({
    method: "query",
    input: { command, options: queryOptions(command, input) },
  }));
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
    const command = candidateRequired ? "candidate" : "update";
    return { method: "query", input: { command, options } };
  });
}
