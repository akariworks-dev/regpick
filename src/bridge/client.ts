import { capture, projectOptions, type ProjectContext } from "./context.js";
import type { ConflictReview, Project, ProjectPlan, ProjectRequest } from "@/sdk/project.js";
import type {
  CandidateOptions,
  CandidatePreview,
  RegpickFailure,
  RegpickClient,
  RegpickOptions,
  RegpickResponse,
  UpdatePlanOptions,
} from "@/sdk/client.js";
import type { ReadCommand } from "./inputs.js";

/** Create an isolated project reader. Loading a config never starts the CLI. */
export function createRegpick(options: RegpickOptions = {}): RegpickClient {
  return reader(projectOptions(options));
}

async function update<C extends "candidate" | "update">(
  context: ProjectContext,
  kind: C,
  input: unknown,
) {
  const request = capture(input);
  if ("error" in request) return request;
  return (await import("./read.js")).readUpdatePreview(context, kind, request.data);
}

function reader(project: ProjectContext): RegpickClient {
  function planUpdate(input: CandidateOptions): Promise<CandidatePreview | RegpickFailure>;
  function planUpdate(input?: UpdatePlanOptions): Promise<RegpickResponse<"update">>;
  function planUpdate(input: UpdatePlanOptions = {}) {
    return update(project, "update", input);
  }

  const read = async <C extends ReadCommand>(command: C, input?: unknown) => {
    const request = capture(input);
    if ("error" in request) return request;
    const { runQuery } = await import("./read.js");
    return runQuery(project, command, request.data);
  };
  return {
    list: (registry) => read("list", registry),
    validate: (registry, options = {}) => read("validate", { registry, options }),
    status: () => read("status"),
    doctor: (options = {}) => read("doctor", options),
    plan: (input) => read("add", input),
    planTracking: (input) => read("track", input),
    planUpdate,
    planRemoval: (input) => read("remove", input),
  };
}

/** The project API has no writer. Snapshot caller-owned inputs before lazy loading. */
export function openProject(options: RegpickOptions = {}): Project {
  const context = projectOptions(options);
  const { status, doctor, list, validate } = reader(context);
  function read<K extends "add" | "update">(
    method: "readConflicts",
    input: unknown,
  ): Promise<ConflictReview<K> | RegpickFailure>;
  function read<K extends ProjectRequest["kind"]>(
    method: "readPlan",
    input: unknown,
  ): Promise<ProjectPlan<K>>;
  async function read(method: "readPlan" | "readConflicts", input: unknown) {
    const snapshot = capture(input);
    if ("error" in snapshot) return snapshot;
    // Each reader validates the request and preserves its operation kind.
    return (await import("./read.js"))[method](context, snapshot.data);
  }
  return {
    status,
    doctor,
    list,
    validate,
    reviewConflicts: (request) => read<typeof request.kind>("readConflicts", request),
    plan: (request, display = {}) => read<typeof request.kind>("readPlan", { request, display }),
    resolve: (draft, answers, display = {}) =>
      read<typeof draft.replay.request.kind>("readPlan", { draft, answers, display }),
    previewCandidate: (input) => update(context, "candidate", input),
  };
}
