//! Keep the public synchronous API. The pure review worker has neither a
//! project path nor a write channel. A malformed response is never success.
import { spawnSync } from "node:child_process";
import type * as Public from "../../src/review.js";
import { executable } from "./binary.js";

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
  return Array.from(roster, ({ project, owner, profile, summary }) => ({
    project,
    owner,
    profile,
    summary: evidence(summary),
  }));
}

function review<T>(request: object): T {
  const result = spawnSync(executable, ["--regpick-review-v1"], {
    input: JSON.stringify({ version: 1, request }),
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("The Regpick review worker failed.");
  const response: unknown = JSON.parse(result.stdout);
  if (response && typeof response === "object" && "version" in response && response.version === 1) {
    if (
      "error" in response &&
      response.error &&
      typeof response.error === "object" &&
      "message" in response.error &&
      typeof response.error.message === "string"
    ) {
      throw new Error(response.error.message);
    }
    if ("value" in response && !("error" in response)) return response.value as T;
  }
  throw new Error("Invalid Regpick review response.");
}

export function summarizeUpdate(input: unknown): Public.ReviewSummary {
  return review({ method: "summarizeUpdate", input: evidence(input) });
}
export function summarizeProject(input: unknown, doctor: unknown): Public.ProjectSummary {
  return review({ method: "summarizeProject", input: evidence(input), doctor: evidence(doctor) });
}
export function summarizeCandidate(input: unknown, doctor: unknown): Public.CandidateSummary {
  return review({ method: "summarizeCandidate", input: evidence(input), doctor: evidence(doctor) });
}
export function summarizeReadiness(input: unknown, doctor: unknown): Public.ReadinessSummary {
  return review({ method: "summarizeReadiness", input: evidence(input), doctor: evidence(doctor) });
}
export function reviewProvenance(input: unknown): ReturnType<typeof Public.reviewProvenance> {
  return (
    review<ReturnType<typeof Public.reviewProvenance> | null>({
      method: "reviewProvenance",
      input: evidence(input),
    }) ?? undefined
  );
}
export function summarizeProvenance(input: unknown): Public.ProvenanceSummary | undefined {
  return (
    review<Public.ProvenanceSummary | null>({
      method: "summarizeProvenance",
      input: evidence(input),
    }) ?? undefined
  );
}
export function pluginId(name: string): string {
  return review({ method: "pluginId", name });
}
export function comparePluginVersions(
  reports: readonly unknown[],
): ReturnType<typeof Public.comparePluginVersions> {
  return review({ method: "comparePluginVersions", reports: Array.from(reports, evidence) });
}

export function evaluateRelease(
  roster: readonly Public.ReviewProject[],
  candidate?: string,
  options: Public.ReleasePolicy = {},
): Public.ReleaseReport {
  if (candidate !== undefined && typeof candidate !== "string")
    throw new Error("Invalid expected candidate SHA-256.");
  const report = review<Public.ReleaseReport>({
    method: "evaluateRelease",
    roster: rows(roster),
    candidate: candidate ?? null,
    options,
  });
  // JSON omits optional fields. Preserve their original JS own-property shape.
  return {
    ...report,
    candidate: report.candidate,
    rows: report.rows.map((row) => ({
      ...row,
      profile: row.profile,
      health: row.health,
      scope: row.scope,
      approval: row.approval,
      external: row.external,
    })),
  };
}

export function evaluateReadiness(
  roster: readonly Public.ReviewProject[],
  candidate: string,
  options: { readonly approval?: Public.RevisionApproval } = {},
): Public.ReadinessEvaluation {
  const report = review<Public.ReadinessEvaluation>({
    method: "evaluateReadiness",
    roster: rows(roster),
    candidate: candidate ?? null,
    options,
  });
  return { ...report, rows: report.rows.map((row) => ({ ...row, profile: row.profile })) };
}

export function renderReadinessMarkdown(
  report: Public.ReadinessEvaluation,
  options: { readonly maxRows?: number } = {},
): string {
  return review({ method: "renderReadinessMarkdown", report, options });
}

export function renderMarkdown(report: Public.ReleaseReport): string {
  return review({ method: "renderMarkdown", report });
}

export function reviewTable(
  roster: readonly Public.ReviewProject[],
  candidate?: string,
  options: Public.ReleasePolicy = {},
): ReturnType<typeof Public.reviewTable> {
  if (candidate !== undefined && typeof candidate !== "string")
    throw new Error("Invalid expected candidate SHA-256.");
  return review({
    method: "reviewTable",
    roster: rows(roster),
    candidate: candidate ?? null,
    options,
  });
}
