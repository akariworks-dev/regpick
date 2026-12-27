import { drift } from "../probes/plan-drift.js";

type Kind = "add" | "update" | "track" | "remove";
type Change = "source" | "target" | "manifest" | "config" | "lock" | "unrelated";
let operation: Kind | "none" = "none";
let input: Change | "none" = "none";
let phase = "initial";
let receipt = "waiting";
let untouched = true;
let matches = false;

export function approve(kind: Kind) {
  if (phase !== "initial") return;
  operation = kind;
  phase = "approved";
}
export function edit(change: Change) {
  if (phase !== "approved") return;
  input = change;
  phase = "edited";
}
export function restore() {
  if (phase === "edited" && receipt === "waiting") phase = "restored";
}
export function apply() {
  if ((phase !== "edited" && phase !== "restored") || receipt !== "waiting") return;
  const result = drift[operation][input][phase];
  receipt = result.status;
  untouched = result.untouched;
  matches = result.matches;
}

export const fileEvidence = () =>
  receipt === "waiting" ||
  phase !== "edited" ||
  (input !== "target" && input !== "lock") ||
  receipt === "stale";
export const registryEvidence = () =>
  receipt === "waiting" ||
  phase !== "edited" ||
  operation === "remove" ||
  input !== "source" ||
  receipt === "stale";
export const projectEvidence = () =>
  receipt === "waiting" ||
  phase !== "edited" ||
  operation === "remove" ||
  (input !== "manifest" && input !== "config") ||
  receipt === "stale";
export const independentRemoval = () =>
  receipt === "waiting" ||
  phase !== "edited" ||
  operation !== "remove" ||
  (input !== "manifest" && input !== "config" && input !== "source") ||
  receipt === "applied";
export const unrelatedEdit = () =>
  receipt === "waiting" || phase !== "edited" || input !== "unrelated" || receipt === "applied";
export const exactRestore = () =>
  receipt === "waiting" || phase !== "restored" || receipt === "applied";
export const staleIsReadOnly = () => receipt !== "stale" || untouched;
export const approvedBytes = () => receipt !== "applied" || matches;
