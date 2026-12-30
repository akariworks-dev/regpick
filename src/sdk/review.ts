// Public wire types for the synchronous review channel.
type SharedRevision = {
  readonly id: string;
  readonly revision: string | null;
};
export type RevisionApproval = {
  readonly candidateId: string;
  readonly projects: readonly {
    readonly project: string;
    readonly profile?: string;
    readonly entries: readonly {
      readonly id: string;
      readonly revision: string;
    }[];
  }[];
};
export type RevisionFinding =
  | {
      readonly code: "missing_approval" | "wrong_profile" | "not_checked";
    }
  | {
      readonly code: "changed" | "missing" | "unexpected" | "retained";
      readonly id: string;
    };
type Outcome =
  | "current"
  | "ready"
  | "merge"
  | "conflict"
  | "missing_base"
  | "dependency_conflict"
  | "untracked"
  | "failed"
  | "not_checked"
  | "wrong_candidate";
type ReviewCounts = {
  readonly components: number;
  readonly writes: number;
  readonly merges: number;
  readonly conflicts: number;
  readonly missingBases: number;
  readonly detached: number;
  readonly packages: number;
  readonly warnings: number;
};
export type ReviewSummary = ReviewCounts & {
  readonly version: 1;
  readonly outcome: Outcome;
  readonly candidateId: string | null;
};
export type ProjectSummary = Omit<ReviewSummary, "version"> & {
  readonly version: 2;
  readonly scope?: {
    readonly components: number;
    readonly registries: number;
  };
  readonly doctor: {
    readonly status: "ok" | "issues_found" | "untracked" | "not_checked" | "failed";
    readonly issues: number;
    readonly warnings: number;
  };
};
export type CandidateSummary = Omit<ProjectSummary, "version"> & {
  readonly version: 3;
  readonly externalDependencies: readonly SharedRevision[];
};
export type ReviewProject = {
  readonly project: string;
  readonly owner: string;
  readonly profile?: string;
  readonly summary?: unknown;
};
/**
 * Doctor evidence is mandatory. A target or approval also requires revision evidence.
 * Omit unused properties. Explicit null and undefined values are invalid.
 */
export type ReleasePolicy = {
  readonly candidate?: string;
  readonly requireExternalRevisions?: boolean;
  readonly approval?: RevisionApproval;
};
/** Readiness always evaluates a specific candidate with revision evidence. */
export type ReadinessPolicy = {
  readonly candidate: string;
  readonly approval?: RevisionApproval;
};
type Assessment = {
  readonly ok: boolean;
  readonly total: number;
  readonly assessed: number;
  readonly current: number;
  readonly passedDoctor: number;
  readonly external?: {
    readonly shared: number;
    readonly different: number;
    readonly retained: number;
  };
  readonly differentExternalIds?: readonly string[];
};
export type ReviewTable = Assessment & { readonly markdown: string };
export type ReleaseRow = {
  readonly project: string;
  readonly owner: string;
  readonly profile?: string;
  readonly status: Outcome;
  readonly reviewed: boolean;
  readonly legacy: boolean;
  readonly health?: ProjectSummary["doctor"];
  readonly scope?: NonNullable<ProjectSummary["scope"]>;
  readonly ok: boolean;
  readonly approval?: readonly RevisionFinding[];
  readonly external?: { readonly count: number; readonly problems: readonly SharedRevision[] };
  readonly counts: ReviewCounts;
};
export type ReleaseReport = Assessment & {
  readonly candidate?: string;
  readonly rows: readonly ReleaseRow[];
  readonly passed: number;
};
export type ProvenanceSummary = {
  readonly version: 1;
  readonly plugins: readonly {
    readonly id: string;
    readonly revision: string;
  }[];
};
export type ReadinessSummary = {
  readonly version: 4;
  readonly candidate: CandidateSummary;
  readonly bases: "ready" | "not_ready" | "not_checked";
  readonly typecheck: "passed" | "failed" | "incomplete" | "no_changes" | "not_checked";
  readonly provenance: ProvenanceSummary | null;
};
export type ReadinessBlocker =
  | "candidate"
  | "doctor"
  | "bases"
  | "types"
  | "plugins"
  | "drift"
  | "conflict"
  | "missing_base"
  | "dependencies"
  | "external"
  | "approval"
  | "failed";
export type ReadinessDecision = "current" | "ready" | "blocked" | "incomplete";
export type ReadinessRow = {
  readonly project: string;
  readonly owner: string;
  readonly profile?: string;
  readonly status: CandidateSummary["outcome"];
  readonly decision: ReadinessDecision;
  readonly blockers: readonly ReadinessBlocker[];
  readonly counts: ReviewCounts;
  readonly bases: ReadinessSummary["bases"];
  readonly typecheck: ReadinessSummary["typecheck"];
  readonly doctor: CandidateSummary["doctor"]["status"];
  readonly differentPluginIds: readonly string[];
  readonly pluginCount: number | null;
};
export type ReadinessEvaluation = {
  readonly ok: boolean;
  readonly candidate: string;
  readonly total: number;
  readonly current: number;
  readonly ready: number;
  readonly blocked: number;
  readonly incomplete: number;
  readonly rows: readonly ReadinessRow[];
};
