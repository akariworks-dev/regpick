import type { FileQuestion } from "./sdk/project.js";
import type { PluginConfig, RegpickPlugin } from "./sdk/index.js";
export type { RegpickPlugin, PluginConfig, PackageManagerPlugin } from "./sdk/index.js";
export type { RegpickResult } from "./sdk/results.generated.js";
export type {
  DoctorOptions,
  ValidationOptions,
  PlanOptions,
  RegpickClient,
  RegpickFailure,
  RegpickOptions,
  RegpickResponse,
  RemovalPlanOptions,
  TrackingPlanOptions,
  UpdatePlanOptions,
} from "./sdk/client.js";
export type {
  ConflictReport,
  ResourceKind,
  ConflictReview,
  ResourceConflict,
  DocumentConflict,
  DocumentQuestion,
  FileAnswerGroup,
  FileAnswer,
  FileQuestion,
  Project,
  ProjectRequest,
  ProjectDisplayOptions,
  ProjectPlan,
  ProjectReference,
  ProjectDraft,
  PackageExecution,
  AddRequest,
  AddPlan,
  TrackRequest,
  TrackPlan,
  RemoveRequest,
  RemovePlan,
  UpdateRequest,
  UpdateDraft,
  UpdateReference,
  UpdatePlan,
} from "./sdk/project.js";
export { createRegpick, openProject } from "@/interfaces/project/client.js";

export type RegpickConfig = Omit<PluginConfig, "plugins"> & {
  readonly plugins: (string | RegpickPlugin)[];
};

export type RegpickConfigInput = {
  readonly [K in keyof RegpickConfig]?: K extends "resolve" | "registry" | "install"
    ? Partial<RegpickConfig[K]>
    : RegpickConfig[K];
};

// Config files (including legacy CommonJS templates) need only this identity function.
// Keep the runtime schema and its ESM dependencies out of the public entry point.
export function defineConfig<T extends RegpickConfigInput>(config: T): T {
  return config;
}

/** Read the optional merge limit detail. Earlier v1 drafts omit it. */
export function getMergeLimit(question: FileQuestion): "size" | "complexity" | undefined {
  if (question.issue !== "too_large" || !("limit" in question)) return undefined;
  const { limit } = question;
  return limit === "size" || limit === "complexity" ? limit : undefined;
}
