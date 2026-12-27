import { roster } from "../probes/roster.js";

type Source =
  | "independent"
  | "same"
  | "relative"
  | "alias"
  | "linked"
  | "roster"
  | "candidate"
  | "checkout"
  | "configured"
  | "during";
type Report =
  | "current"
  | "missing"
  | "wrong"
  | "failed"
  | "outcome"
  | "doctor"
  | "bases"
  | "types"
  | "reversed";
let source: Source | "none" = "none";
let report: Report | "none" = "none";
let result = "pending";

// The first project supplied a v4 artifact or a local checkout. Neither
// a file alias nor a second selector for the same scope is another job.
export function list(mode: Source) {
  if (source === "none") source = mode;
}

export function supply(value: Report) {
  if (source === "none" || report !== "none") return;
  if (source === "during") {
    if (value === "failed" || value === "missing") report = value;
    return;
  }
  if (source === "independent" || value === "current") report = value;
}

export function checkRoster() {
  if (report !== "none" && result === "pending") result = roster[source][report];
}

export const independentJobs = () =>
  result === "pending" || source !== "independent" || report !== "current" || result === "current";
export const distinctPaths = () =>
  result === "pending" || (source !== "same" && source !== "relative") || result === "invalid";
export const distinctFiles = () =>
  result === "pending" || (source !== "alias" && source !== "linked") || result === "invalid";
export const distinctCheckouts = () =>
  result === "pending" ||
  (source !== "checkout" && source !== "configured") ||
  result === "invalid";
export const unambiguousInputs = () =>
  result === "pending" || (source !== "roster" && source !== "candidate") || result === "invalid";
export const missingOrWrong = () =>
  result === "pending" ||
  source === "during" ||
  (report !== "missing" && report !== "wrong") ||
  result === "incomplete";
export const failedBlocks = () =>
  result === "pending" || source === "during" || report !== "failed" || result === "blocked";
export const beforeCheckout = () =>
  result === "pending" ||
  source !== "during" ||
  result === (report === "failed" ? "blocked" : "incomplete");
export const unambiguousResult = () =>
  result === "pending" ||
  report === "current" ||
  report === "wrong" ||
  report === "failed" ||
  report === "missing" ||
  result === "incomplete";
