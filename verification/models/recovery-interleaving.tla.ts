import { edits } from "../probes/recovery-interleaving.js";

type Kind = "replace" | "create" | "delete";
let operation: Kind | "none" = "none";
let phase = "initial";
let point = "stable";
let stopped = false;
let saved = false;
let restored = false;
let retained = false;
let safe = true;
let clean = true;

export function interrupt(kind: Kind) {
  if (phase !== "initial") return;
  operation = kind;
  phase = "before";
}
export function restoreFile() {
  if (phase === "before") phase = "between";
  else if (phase === "between") phase = "after";
}
export function edit() {
  if (phase !== "before" && phase !== "between" && phase !== "after") return;
  point = phase;
  phase = "edited";
}
export function check() {
  if (phase !== "edited" && phase !== "after") return;
  const result = edits[operation][point];
  stopped = !result.completed;
  saved = result.saved;
  restored = result.restored;
  retained = result.retained;
  if (point === "before" || point === "between") phase = "blocked";
  else {
    clean = result.clean;
    phase = "done";
  }
}
export function retry() {
  if (phase !== "blocked") return;
  safe = edits[operation][point].repeatSafe;
  phase = "retried";
}
export function setAsideAndRetry() {
  if (phase !== "retried") return;
  clean = edits[operation][point].clean;
  phase = "done";
}

export const stopOnEdit = () => phase !== "blocked" || stopped;
export const journalRetained = () => phase !== "blocked" || retained;
export const preserveEdit = () => point === "stable" || phase === "edited" || saved;
export const wholePreflight = () => phase !== "blocked" || point !== "before" || !restored;
export const restoredPrefix = () => phase !== "blocked" || point !== "between" || restored;
export const safeRetry = () => safe;
export const finishUncontested = () =>
  phase !== "done" ||
  (point !== "stable" && point !== "after") ||
  (!stopped && !retained && restored);
export const finalContents = () => clean;
