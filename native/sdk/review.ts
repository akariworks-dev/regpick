//! Keep the public synchronous API. The pure review worker has neither a
//! project path nor a write channel. A malformed response is never success.
import { spawnSync } from "node:child_process";
import type * as Public from "../../src/review.js";
import { executable } from "./binary.js";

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
  return review({ method: "summarizeUpdate", input: input ?? null });
}
export function summarizeProject(input: unknown, doctor: unknown): Public.ProjectSummary {
  return review({ method: "summarizeProject", input: input ?? null, doctor: doctor ?? null });
}
export function summarizeCandidate(input: unknown, doctor: unknown): Public.CandidateSummary {
  return review({ method: "summarizeCandidate", input: input ?? null, doctor: doctor ?? null });
}
export function summarizeReadiness(input: unknown, doctor: unknown): Public.ReadinessSummary {
  return review({ method: "summarizeReadiness", input: input ?? null, doctor: doctor ?? null });
}
export function reviewProvenance(input: unknown): ReturnType<typeof Public.reviewProvenance> {
  return (
    review<ReturnType<typeof Public.reviewProvenance> | null>({
      method: "reviewProvenance",
      input: input ?? null,
    }) ?? undefined
  );
}
export function summarizeProvenance(input: unknown): Public.ProvenanceSummary | undefined {
  return (
    review<Public.ProvenanceSummary | null>({
      method: "summarizeProvenance",
      input: input ?? null,
    }) ?? undefined
  );
}
export function pluginId(name: string): string {
  return review({ method: "pluginId", name });
}
export function comparePluginVersions(
  reports: readonly unknown[],
): ReturnType<typeof Public.comparePluginVersions> {
  return review({ method: "comparePluginVersions", reports });
}
