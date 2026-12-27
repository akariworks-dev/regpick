import { legacy } from "../probes/legacy-recovery.js";

type Claims = "single" | "both" | "dependent";
type Layout = "file" | "directory" | "absent";
let claims: Claims | "none" = "none";
let layout: Layout | "none" = "none";
let stage = "initial";
let reason = "none";
let reported = false;
let readOnly = true;
let action = "none";
let restored = false;
let receipt = "none";
let preserved = true;
let unchanged = true;
let detached = false;
let health = "unknown";

export function record(value: Claims) {
  if (stage !== "initial") return;
  claims = value;
  stage = "tracked";
}
export function replace(value: Layout) {
  if (stage !== "tracked" || (value === "absent" && claims === "single")) return;
  layout = value;
  stage = "damaged";
}
export function inspect() {
  if (stage !== "damaged") return;
  const result = legacy[layout][claims].stable;
  reported = result.reported;
  reason = result.reason;
  stage = "inspected";
}
export function preview() {
  if (stage !== "inspected") return;
  const result = legacy[layout][claims].stable;
  readOnly = result.readOnly;
  action = result.action;
  stage = "reviewed";
}
export function restore() {
  if (stage === "reviewed" && claims !== "dependent") restored = true;
}
export function apply() {
  if (stage !== "reviewed" || claims === "dependent") return;
  const result = legacy[layout][claims][restored ? "restored" : "stable"];
  receipt = result.receipt;
  preserved = result.preserved;
  unchanged = result.unchanged;
  detached = result.detached;
  health = result.health;
  stage = "finished";
}

export const diagnosis = () =>
  stage === "initial" ||
  stage === "tracked" ||
  stage === "damaged" ||
  (reported &&
    reason ===
      (layout === "file"
        ? "parent_file"
        : layout === "directory"
          ? "directory"
          : "tracked_parent"));
export const previewOnly = () => readOnly;
export const safeAction = () =>
  (stage !== "reviewed" && stage !== "finished") ||
  claims === "dependent" ||
  action === (layout === "absent" ? "missing" : "keep_unsafe");
export const requiredOwner = () =>
  stage !== "reviewed" || claims !== "dependent" || action === "dependent";
export const releaseSelected = () =>
  stage !== "finished" || restored || (receipt === "applied" && detached);
export const keepLocal = () => preserved;
export const restoredTarget = () =>
  stage !== "finished" || !restored || (receipt === "stale" && unchanged);
export const remainingIssues = () =>
  stage !== "finished" || restored || health === (layout === "absent" ? "issues_found" : "ok");
