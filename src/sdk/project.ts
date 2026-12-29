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
export type ProjectRequest<K extends Kind = Kind> = Requests[K] & { readonly kind: K };
type Install = "add" | "update";

/** One file or shared document decision recorded in replay order. */
export type ProjectDecision = {
  readonly id: string;
  readonly ids?: never;
  readonly choice: "local" | "registry" | "skip-component";
};
/** Select one active question or a group of active questions in a single step. */
export type ProjectSelection =
  | ProjectDecision
  | {
      readonly ids: readonly string[];
      readonly id?: never;
      readonly choice: ProjectDecision["choice"];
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
  readonly request: ProjectRequest<K>;
  readonly answers: readonly ProjectDecision[];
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
} & (
  | { readonly questions: readonly [FileQuestion, ...FileQuestion[]]; readonly documents?: never }
  | {
      readonly questions: readonly [];
      readonly documents: readonly [DocumentQuestion, ...DocumentQuestion[]];
    }
);
export type ProjectReference<K extends Kind = Kind> = Replay<K> & { readonly planId: string };
type Preview<K extends Kind> = Exclude<RegpickResponse<K>, RegpickFailure>;
type NoExecution = { readonly kind: "none"; readonly commands: readonly [] };
type PackageCommand = { readonly command: string; readonly args: readonly string[] };
export type PackageExecution =
  | NoExecution
  | { readonly kind: "offline"; readonly commands: readonly [] }
  | {
      readonly kind: "install";
      readonly manager: string;
      readonly commands: readonly [PackageCommand, ...PackageCommand[]];
    };

type AddView = Omit<Preview<"add">, "typecheck">;
type UpdateView = Omit<Preview<"update">, "candidateId" | "externalDependencies" | "typecheck">;
type TrackView<S extends Preview<"track">["status"]> = Preview<"track"> & { readonly status: S };
type Ready<K extends Kind, V> = {
  readonly status: "ready";
  readonly ref: ProjectReference<K>;
  readonly view: V;
  readonly execution: K extends Install ? PackageExecution : NoExecution;
};
type Unchanged<V> = { readonly status: "unchanged"; readonly view: V };
type Stale = { readonly status: "stale" };
type Plans = {
  add: Ready<"add", AddView> | Unchanged<AddView> | ProjectDraft<"add"> | Stale;
  update:
    | Ready<
        "update",
        UpdateView & { readonly status: "updates_available"; readonly planId: string }
      >
    | Unchanged<UpdateView & { readonly status: "up_to_date"; readonly planId?: never }>
    | ProjectDraft<"update">
    | Stale;
  track:
    | Ready<"track", TrackView<"ready">>
    | Unchanged<TrackView<"already_tracked">>
    | { readonly status: "blocked"; readonly view: TrackView<"unverified"> };
  remove: Ready<"remove", Preview<"remove">>;
};

/** The operation determines the possible outcomes, view and package permissions. */
export type ProjectPlan<K extends Kind = Kind> = Plans[K] | RegpickFailure;
export type ProjectDisplayOptions = {
  readonly diff?: boolean;
  /** Include component origins for updates. Never part of the approval. */
  readonly explain?: boolean;
};
export interface Project extends Pick<RegpickClient, "status" | "doctor" | "list" | "validate"> {
  plan<K extends Kind>(
    request: ProjectRequest<K>,
    display?: ProjectDisplayOptions,
  ): Promise<ProjectPlan<K>>;
  reviewConflicts<K extends Install>(
    request: ProjectRequest<K>,
  ): Promise<ConflictReview<K> | RegpickFailure>;
  resolve<K extends Install>(
    draft: ProjectDraft<K>,
    answers: readonly ProjectSelection[],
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
export interface Writer {
  apply(ref: ProjectReference, consent: WriteConsent): Promise<ProjectReceipt>;
}
