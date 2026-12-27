import { readiness } from "../probes/readiness.js";

type Plan = "current" | "upgrade" | "merge" | "introduce" | "diagnostics" | "overlap" | "conflict";
type Doctor =
  | "same"
  | "edited"
  | "subset"
  | "name"
  | "source"
  | "version"
  | "duplicate"
  | "path"
  | "missing"
  | "failed";
let plan: Plan | "none" = "none";
let health: Doctor | "none" = "none";
let decision = "pending";

// Either job can finish first. A conflict or failed inspection remains a
// blocker even if the other job supplied incomplete evidence.
export function preview(value: Plan) {
  if (plan === "none") plan = value;
}
export function inspect(value: Doctor) {
  if (health === "none") health = value;
}
export function collect() {
  if (decision === "pending" && plan !== "none" && health !== "none")
    decision = readiness[plan][health];
}

const blocked = () => plan === "conflict" || health === "failed";
const consistent = () => health === "same" || health === "subset" || health === "edited";
export const explicitFailure = () => decision === "pending" || !blocked() || decision === "blocked";
export const compatibleResults = () =>
  decision === "pending" ||
  !consistent() ||
  (plan !== "current" && plan !== "upgrade" && plan !== "introduce") ||
  decision === (plan === "current" ? "current" : "ready");
export const sameComponent = () =>
  decision === "pending" ||
  blocked() ||
  (health !== "name" && health !== "source") ||
  decision === "incomplete";
export const installedVersion = () =>
  decision === "pending" || blocked() || health !== "version" || decision === "incomplete";
export const distinctOwners = () =>
  decision === "pending" ||
  blocked() ||
  (health !== "duplicate" && health !== "path") ||
  decision === "incomplete";
export const inspectionRequired = () =>
  decision === "pending" || blocked() || health !== "missing" || decision === "incomplete";
export const compilerEvidence = () =>
  decision === "pending" || !consistent() || plan !== "diagnostics" || decision === "incomplete";
export const mergeEvidence = () =>
  decision === "pending" || !consistent() || plan !== "overlap" || decision === "incomplete";
export const localEditRequired = () =>
  decision === "pending" ||
  !consistent() ||
  plan !== "merge" ||
  decision === (health === "edited" ? "ready" : "incomplete");
