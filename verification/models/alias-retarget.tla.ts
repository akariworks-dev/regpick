import { aliases } from "../probes/alias-retarget.js";

type Operation = "create" | "replace";
let operation: Operation | "none" = "none";
let stage = "initial";
let point = "stable";
let outcome = "waiting";
let wrote = false;
let committed = false;
let pending = false;
let peerSafe = true;
let restored = false;

export function approve(kind: Operation) {
  if (stage !== "initial") return;
  operation = kind;
  stage = "review";
}
export function advance() {
  if (point !== "stable") return;
  if (stage === "review") stage = "first";
  else if (stage === "first") stage = "sync";
  else if (stage === "sync") stage = "published";
}
export function redirect() {
  if (stage !== "initial" && outcome === "waiting") point = stage;
}
export function finish() {
  if (outcome !== "waiting" || (point === "stable" && stage !== "published")) return;
  const result = aliases[operation][point];
  outcome = result.outcome;
  wrote = result.wrote;
  committed = result.committed;
  pending = result.pending;
  peerSafe = result.peerSafe;
  stage = "done";
}
export function recover() {
  if (stage !== "done" || !pending) return;
  restored = aliases[operation][point].restored;
  stage = "recovered";
}

export const stableWrite = () =>
  outcome === "waiting" ||
  point !== "stable" ||
  (outcome === "applied" && wrote && committed && !pending);
export const reviewBound = () =>
  outcome === "waiting" || point !== "review" || (outcome === "stale" && !pending && !wrote);
export const beforeWrite = () => point !== "first" || !wrote;
export const beforePublish = () => point !== "sync" || !wrote;
export const noRedirectedWrite = () => peerSafe;
export const noCommit = () => point === "stable" || !committed;
export const interruptedWrite = () =>
  outcome === "waiting" ||
  point === "stable" ||
  point === "review" ||
  (outcome === "stopped" && pending);
export const physicalRollback = () => stage !== "recovered" || restored;
