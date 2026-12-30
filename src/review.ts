//! Keep the public synchronous API. The pure review worker has neither a
//! project path nor a write channel. A malformed response is never success.
import { dataChannel } from "./bridge/sync.js";
import { reviewOutputs } from "./contract/review.js";
import type { ComponentOrigin } from "./sdk/results.generated.js";
import type * as Public from "./sdk/review.js";
export type {
  RevisionApproval,
  RevisionFinding,
  ReviewSummary,
  ProjectSummary,
  CandidateSummary,
  ReviewProject,
  ReleasePolicy,
  ReleaseReport,
  ReleaseRow,
  ReviewTable,
  ReadinessPolicy,
  ProvenanceSummary,
  ReadinessSummary,
  ReadinessBlocker,
  ReadinessDecision,
  ReadinessRow,
  ReadinessEvaluation,
} from "./sdk/review.js";

type Provenance = readonly ComponentOrigin[] | undefined;
type PluginComparison = {
  readonly ok: boolean;
  readonly incomplete: readonly number[];
  readonly differentPluginIds: readonly string[];
};

// Unknown evidence must not turn into a different, valid report via a
// toJSON hook, omitted undefined fields or NaN becoming null. Copy only
// JSON data, preserve key presence, and fail closed per observation.
function evidence(value: unknown): unknown {
  const active = new WeakSet<object>();
  function copy(item: unknown, depth: number): unknown {
    if (item === null || typeof item === "boolean" || typeof item === "string") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object") return {};
    if (depth > 100 || active.has(item)) throw new TypeError();
    active.add(item);
    const out: Record<string, unknown> | unknown[] = Array.isArray(item) ? [] : Object.create(null);
    if (Array.isArray(out)) {
      for (let i = 0; i < (item as unknown[]).length; i++) {
        const d = Object.getOwnPropertyDescriptor(item, i);
        if (!d || !("value" in d)) throw new TypeError();
        out.push(copy(d.value, depth + 1));
      }
    } else {
      for (const key of Object.keys(item)) {
        const d = Object.getOwnPropertyDescriptor(item, key);
        out[key] = copy(d?.value, depth + 1);
      }
    }
    active.delete(item);
    return out;
  }
  try {
    return copy(value, 0);
  } catch {
    return null;
  }
}

function rows(roster: readonly Public.ReviewProject[]) {
  return Array.from(roster, ({ project, owner, profile, summary }) => {
    // A caller-supplied toJSON must not replace the identity of a project.
    if (
      typeof project !== "string" ||
      typeof owner !== "string" ||
      (profile !== undefined && typeof profile !== "string")
    )
      throw new TypeError("Invalid project, owner or profile in review roster.");
    return { project, owner, profile, summary: evidence(summary) };
  });
}

const review = dataChannel("review", reviewOutputs);

export function summarizeUpdate(input: unknown): Public.ReviewSummary {
  return review("summarizeUpdate", { input: evidence(input) });
}
export function summarizeProject(input: unknown, doctor: unknown): Public.ProjectSummary {
  return review("summarizeProject", { input: evidence(input), doctor: evidence(doctor) });
}
export function summarizeCandidate(input: unknown, doctor: unknown): Public.CandidateSummary {
  return review("summarizeCandidate", { input: evidence(input), doctor: evidence(doctor) });
}
export function summarizeReadiness(input: unknown, doctor: unknown): Public.ReadinessSummary {
  return review("summarizeReadiness", { input: evidence(input), doctor: evidence(doctor) });
}
export function reviewProvenance(input: unknown): Provenance {
  return review("reviewProvenance", { input: evidence(input) }) ?? undefined;
}
export function summarizeProvenance(input: unknown): Public.ProvenanceSummary | undefined {
  return review("summarizeProvenance", { input: evidence(input) }) ?? undefined;
}
export function pluginId(name: string): string {
  return review("pluginId", { name });
}
export function comparePluginVersions(reports: readonly unknown[]): PluginComparison {
  return review("comparePluginVersions", { reports: Array.from(reports, evidence) });
}

// A third positional argument could carry approval requirements. Never
// silently discard it, even when the previous candidate argument was omitted.
function assessment(roster: readonly Public.ReviewProject[], policy: object, arity: number) {
  if (
    arity > 2 ||
    !policy ||
    typeof policy !== "object" ||
    (Object.getPrototypeOf(policy) !== Object.prototype &&
      Object.getPrototypeOf(policy) !== null) ||
    Reflect.ownKeys(policy).length !== Object.keys(policy).length
  )
    throw new TypeError(
      "Invalid review policy. Pass (roster, { candidate, approval }) using plain data.",
    );
  return { roster: rows(roster), policy: evidence(policy) };
}

export function evaluateRelease(
  roster: readonly Public.ReviewProject[],
  policy: Public.ReleasePolicy = {},
): Public.ReleaseReport {
  return review("evaluateRelease", assessment(roster, policy, arguments.length));
}

export function evaluateReadiness(
  roster: readonly Public.ReviewProject[],
  policy: Public.ReadinessPolicy,
): Public.ReadinessEvaluation {
  return review("evaluateReadiness", assessment(roster, policy, arguments.length));
}

export function renderReadinessMarkdown(
  report: Public.ReadinessEvaluation,
  options: { readonly maxRows?: number } = {},
): string {
  return review("renderReadinessMarkdown", { report, options });
}

export function renderMarkdown(report: Public.ReleaseReport): string {
  return review("renderMarkdown", { report });
}

export function reviewTable(
  roster: readonly Public.ReviewProject[],
  policy: Public.ReleasePolicy = {},
): Public.ReviewTable {
  return review("reviewTable", assessment(roster, policy, arguments.length));
}
