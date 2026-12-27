import { writers } from "../probes/concurrent-writers.js";
type Name = "direct" | "alias";
type Point = "file" | "lock" | "committed";
type Exit = "finish" | "crash";

let name: Name | "none" = "none";
let point: Point | "none" = "none";
let exit: Exit | "none" = "none";
let phase = "initial";
let refused = true;
let preserved = true;
let retry = "waiting";
let retrySafe = true;
let stable = true;
let final = "waiting";
let single = true;

export function start(path: Name) {
  if (phase !== "initial") return;
  name = path;
  phase = "locked";
}
export function reach(boundary: Point) {
  if (phase !== "locked") return;
  point = boundary;
  phase = "paused";
}
export function compete() {
  if (phase !== "paused") return;
  const pair = writers[name][point];
  refused = pair.finish.refused && pair.crash.refused;
  preserved = pair.finish.preserved && pair.crash.preserved;
  phase = "contested";
}
export function close(result: Exit) {
  if (phase !== "contested") return;
  exit = result;
  phase = "closed";
}
export function retryPlan() {
  if (phase !== "closed") return;
  const result = writers[name][point][exit];
  retry = result.retry;
  retrySafe = result.retrySafe;
  if (exit === "crash") phase = "pending";
  else {
    stable = result.stable;
    phase = "idle";
  }
}
export function recover() {
  if (phase !== "pending") return;
  stable = writers[name][point][exit].stable;
  phase = "idle";
}
export function replay() {
  if (phase !== "idle") return;
  const result = writers[name][point][exit];
  final = result.final;
  single = result.single;
  phase = "done";
}

export const liveExclusion = () => refused;
export const activeFilesIntact = () => preserved;
export const afterCommit = () => retry === "waiting" || exit !== "finish" || retry === "stale";
export const explicitRecovery = () =>
  retry === "waiting" || exit !== "crash" || retry === "recovery_required";
export const retryReadOnly = () => retrySafe;
export const durableState = () => stable;
export const replayAfterRollback = () =>
  final === "waiting" || exit !== "crash" || point === "committed" || final === "applied";
export const staleAfterCommit = () =>
  final === "waiting" || (exit === "crash" && point !== "committed") || final === "stale";
export const singleOwner = () => single;
