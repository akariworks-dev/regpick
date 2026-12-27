import { reports } from "../probes/schema-evolution.js";

type Variant =
  | "original"
  | "changed"
  | "failure"
  | "inconsistent"
  | "future"
  | "missing"
  | "unknown"
  | "extra"
  | "duplicate"
  | "encoding";
let update: Variant | "none" = "none";
let doctor: Variant | "none" = "none";
let preview = "waiting";
let inspection = "waiting";
let retainedUpdate = false;
let retainedDoctor = false;
let outcome = "waiting";
let health = "waiting";
let accepted = false;

// The two documents may arrive in either order. The collector reads each once.
export function readUpdate(variant: Variant) {
  if (update !== "none") return;
  update = variant;
  preview = reports.updates[variant].status;
  retainedUpdate = reports.updates[variant].retained;
}
export function readDoctor(variant: Variant) {
  if (doctor !== "none") return;
  doctor = variant;
  inspection = reports.doctors[variant].status;
  retainedDoctor = reports.doctors[variant].retained;
}
export function review() {
  if (update === "none" || doctor === "none" || outcome !== "waiting") return;
  const decision = reports.pairs[update][doctor];
  outcome = decision.outcome;
  health = decision.health;
  accepted = decision.ok;
}

export const losslessRead = () =>
  ((update !== "original" &&
    update !== "changed" &&
    update !== "failure" &&
    update !== "inconsistent") ||
    (preview === "parsed" && retainedUpdate)) &&
  ((doctor !== "original" &&
    doctor !== "changed" &&
    doctor !== "failure" &&
    doctor !== "inconsistent") ||
    (inspection === "parsed" && retainedDoctor));
export const futureVersion = () =>
  (update !== "future" || preview === "version_2") &&
  (doctor !== "future" || inspection === "version_2");
export const closedContract = () =>
  ((update !== "extra" && update !== "missing" && update !== "unknown") ||
    preview === "invalid_result") &&
  ((doctor !== "extra" && doctor !== "missing" && doctor !== "unknown") ||
    inspection === "invalid_result");
export const unambiguousText = () =>
  ((update !== "duplicate" && update !== "encoding") || preview === "invalid_json") &&
  ((doctor !== "duplicate" && doctor !== "encoding") || inspection === "invalid_json");
export const onlyCurrentPasses = () =>
  outcome === "waiting" || accepted === (update === "original" && doctor === "original");
export const changedEvidence = () =>
  outcome === "waiting" ||
  ((update !== "changed" || outcome === "ready") &&
    (doctor !== "changed" || health === "issues_found"));
export const failedCommand = () =>
  outcome === "waiting" ||
  ((update !== "failure" || outcome === "failed") && (doctor !== "failure" || health === "failed"));
export const unverifiableEvidence = () =>
  outcome === "waiting" ||
  (((preview === "parsed" && update !== "inconsistent") || outcome === "not_checked") &&
    ((inspection === "parsed" && doctor !== "inconsistent") || health === "not_checked"));
