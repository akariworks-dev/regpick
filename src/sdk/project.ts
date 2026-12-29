import type { PreviewFile, ResourceConflict } from "./results.generated.js";
import type {
  PlanOptions,
  TrackingPlanOptions,
  RemovalPlanOptions,
  RegpickClient,
  RegpickFailure,
  RegpickResponse,
  UpdatePlanOptions,
} from "./client.js";

export type UpdateRequest = Omit<
  UpdatePlanOptions,
  "diff" | "typecheck" | "explain" | "candidate"
> & {
  readonly kind: "update";
  readonly saveBase?: boolean;
  /** Offer explicit CSS and JSON decisions after file conflicts. */
  readonly reviewDocuments?: boolean;
  readonly candidate?: never;
};
export type AddRequest = Omit<PlanOptions, "diff" | "typecheck"> & {
  readonly kind: "add";
  readonly saveBase?: boolean;
  /** Offer explicit CSS and JSON decisions after file conflicts. */
  readonly reviewDocuments?: boolean;
};
export type TrackRequest = Omit<TrackingPlanOptions, "diff" | "bases"> & { readonly kind: "track" };
export type RemoveRequest = RemovalPlanOptions & { readonly kind: "remove" };
type Requests = {
  add: AddRequest;
  update: UpdateRequest;
  track: TrackRequest;
  remove: RemoveRequest;
};
type Kind = keyof Requests;
export type ProjectRequest = Requests[Kind];
type Install = "add" | "update";

export type FileAnswer = {
  readonly id: string;
  readonly choice: "local" | "registry" | "skip-component";
};
export type FileAnswerGroup = {
  readonly ids: readonly string[];
  readonly choice: FileAnswer["choice"];
};
export type { ResourceConflict };
export type DocumentConflict = Extract<
  ResourceConflict,
  { kind: "css-variable" | "json-property" }
>;
export type ResourceKind = ResourceConflict["kind"];
/** Shared read-only fields of successful CLI and Project API conflict reviews. */
export type ConflictReport = Pick<
  Exclude<RegpickResponse<"conflicts">, RegpickFailure>,
  "status" | "total" | "counts" | "conflicts" | "unverifiedPackages"
>;
/** Initial selection only. An empty review does not authorize an installation. */
export type ConflictReview<K extends Install = Install> = ConflictReport & {
  readonly version: 1;
  readonly draft?: ProjectDraft<K>;
};
/** File size and line limits produce too_large. Edit limits produce too_complex. */
export type MergeIssue = NonNullable<PreviewFile["mergeIssue"]>;
export type FileQuestion = {
  readonly id: string;
  readonly component: string;
  readonly source: string;
  readonly path: string;
  /** Omitted for an ordinary local edit. */
  readonly issue?: MergeIssue;
  readonly diff?: string | null;
};
type Replay<K extends Kind> = {
  readonly version: 1;
  readonly request: Requests[K] & { readonly kind: K };
  readonly answers: readonly FileAnswer[];
};
export type DocumentQuestion = {
  readonly id: string;
  readonly conflict: DocumentConflict;
  readonly allowLocal: boolean;
  readonly allowRegistry: boolean;
  /** Use the owner's id with "skip-component", the question id otherwise. */
  readonly owners: readonly { readonly id: string; readonly owner: string }[];
};
export type ProjectDraft<K extends Install = Install> = {
  readonly status: "needs_decision";
  readonly draftId: string;
  readonly replay: Replay<K>;
  readonly questions: readonly FileQuestion[];
  readonly documents?: readonly DocumentQuestion[];
};
export type ProjectReference<K extends Kind = Kind> = Replay<K> & { readonly planId: string };
type Preview<K extends Kind> = Exclude<RegpickResponse<K>, RegpickFailure>;
export type PackageExecution =
  | { readonly kind: "none" | "offline"; readonly commands: readonly [] }
  | {
      readonly kind: "install";
      readonly manager: string;
      readonly commands: readonly {
        readonly command: string;
        readonly args: readonly string[];
      }[];
    };
export type ProjectPlan<K extends Kind = Kind> =
  | RegpickFailure
  | ([Extract<K, Install>] extends [never] ? never : ProjectDraft<Extract<K, Install>>)
  | (K extends "track" ? { readonly status: "blocked"; readonly view: Preview<"track"> } : never)
  | { readonly status: "stale" }
  | { readonly status: "unchanged"; readonly view: Preview<K> }
  | {
      readonly status: "ready";
      readonly ref: ProjectReference<K>;
      readonly view: Preview<K>;
      readonly execution: PackageExecution;
    };

export type UpdateDraft = ProjectDraft<"update">;
export type UpdateReference = ProjectReference<"update">;
export type UpdatePlan = ProjectPlan<"update">;
export type AddPlan = ProjectPlan<"add">;
export type TrackPlan = ProjectPlan<"track">;
export type RemovePlan = ProjectPlan<"remove">;
export type ProjectDisplayOptions = {
  readonly diff?: boolean;
  /** Include component origins for updates. Never part of the approval. */
  readonly explain?: boolean;
};
export interface Project extends Pick<RegpickClient, "status" | "doctor" | "list" | "validate"> {
  plan<K extends Kind>(
    request: Requests[K] & { readonly kind: K },
    display?: ProjectDisplayOptions,
  ): Promise<ProjectPlan<K>>;
  reviewConflicts<K extends Install>(
    request: Requests[K] & { readonly kind: K },
  ): Promise<ConflictReview<K> | RegpickFailure>;
  resolve<K extends Install>(
    draft: ProjectDraft<K>,
    answers: readonly (FileAnswer | FileAnswerGroup)[],
    display?: ProjectDisplayOptions,
  ): Promise<ProjectPlan<K>>;
  previewCandidate(
    input: UpdatePlanOptions & { readonly candidate: string; readonly registry: string },
  ): Promise<RegpickResponse<"update">>;
}

export type WriteConsent = { readonly project: true; readonly packages: "allow" | "deny" };
export type ProjectReceipt =
  | RegpickFailure
  | { readonly status: "stale" | "recovery_required" }
  | {
      readonly status: "packages_failed";
      readonly planId: string;
      readonly error: RegpickFailure["error"];
    }
  | {
      readonly status: "applied";
      readonly planId: string;
      readonly packages: "installed" | "deferred" | "none";
    };
export type UpdateReceipt = ProjectReceipt;
export interface Writer {
  apply(ref: ProjectReference, consent: WriteConsent): Promise<ProjectReceipt>;
}
