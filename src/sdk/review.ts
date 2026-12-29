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
      code: "missing_approval" | "wrong_profile" | "not_checked";
    }
  | {
      code: "changed" | "missing" | "unexpected" | "retained";
      id: string;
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
export type ReviewSummary = {
  readonly version: 1;
  readonly outcome: Outcome;
  readonly candidateId: string | null;
  readonly components: number;
  readonly writes: number;
  readonly merges: number;
  readonly conflicts: number;
  readonly missingBases: number;
  readonly detached: number;
  readonly packages: number;
  readonly warnings: number;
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
export type ReleasePolicy = {
  /** Retained for existing callers. A successful release always requires doctor evidence. */
  readonly requireDoctor?: boolean;
  readonly requireExternalRevisions?: boolean;
  readonly approval?: RevisionApproval;
};
export type ReleaseReport = {
  external?:
    | {
        shared: number;
        different: number;
        retained: number;
      }
    | undefined;
  differentExternalIds?: string[] | undefined;
  ok: boolean;
  candidate: string | undefined;
  requireDoctor: boolean;
  rows: {
    project: string;
    owner: string;
    profile: string | undefined;
    status: Outcome;
    reviewed: boolean;
    legacy: boolean;
    health:
      | {
          status: "untracked" | "failed" | "not_checked" | "ok" | "issues_found";
          issues: number;
          warnings: number;
        }
      | undefined;
    scope:
      | {
          components: number;
          registries: number;
        }
      | undefined;
    ok: boolean;
    approval: RevisionFinding[] | undefined;
    external:
      | {
          count: number;
          problems: {
            id: string;
            revision: string | null;
          }[];
        }
      | undefined;
    counts: {
      components: number;
      writes: number;
      merges: number;
      conflicts: number;
      missingBases: number;
      detached: number;
      packages: number;
      warnings: number;
    };
  }[];
  passed: number;
  total: number;
  assessed: number;
  current: number;
  passedDoctor: number;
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
  readonly profile: string | undefined;
  readonly status: CandidateSummary["outcome"];
  readonly decision: ReadinessDecision;
  readonly blockers: ReadinessBlocker[];
  readonly counts: ReleaseReport["rows"][number]["counts"];
  readonly bases: ReadinessSummary["bases"];
  readonly typecheck: ReadinessSummary["typecheck"];
  readonly doctor: CandidateSummary["doctor"]["status"];
  readonly differentPluginIds: string[];
  readonly pluginCount: number | null;
};
export type ReadinessEvaluation = {
  ok: boolean;
  candidate: string;
  total: number;
  current: number;
  ready: number;
  blocked: number;
  incomplete: number;
  rows: ReadinessRow[];
};
