import { coverage } from "../probes/program-coverage.js";

type Selection = "files" | "include" | "exclude" | "inherited";
type Route = "omitted" | "listed" | "reference" | "import";
type Change = "valid" | "invalid";
let selection: Selection | "none" = "none";
let route: Route | "none" = "none";
let change: Change | "none" = "none";
let status = "pending";
let previewCodes = "";
let token = "pending";
let review = "pending";
let membership = "pending";
let actualCodes = "";

// The independent compiler and the review can be inspected in either order.
// Membership comes from tsc --listFiles after a separate installation.
export function configure(value: Selection) {
  if (selection === "none") selection = value;
}
export function reach(value: Route) {
  if (route === "none") route = value;
}
export function declare(value: Change) {
  if (change === "none") change = value;
}
export function preview() {
  if (selection === "none" || route === "none" || change === "none" || status !== "pending") return;
  status = coverage[selection][route][change].status;
  previewCodes = coverage[selection][route][change].previewCodes;
}
export function inspectReview() {
  if (status === "pending" || review !== "pending") return;
  token = coverage[selection][route][change].token;
  review = coverage[selection][route][change].review;
}
export function compileCopy() {
  if (status === "pending" || membership !== "pending") return;
  membership = coverage[selection][route][change].included ? "included" : "omitted";
  actualCodes = coverage[selection][route][change].actualCodes;
}

export const outsideIncomplete = () => membership !== "omitted" || status === "incomplete";
export const coveredPass = () =>
  membership !== "included" || actualCodes !== "" || status === "passed";
export const coveredFailure = () =>
  membership !== "included" || actualCodes === "" || status === "failed";
export const coveredCodes = () => membership !== "included" || previewCodes === actualCodes;
export const noUncheckedApproval = () =>
  membership === "pending" ||
  token === "pending" ||
  (membership === "included" && actualCodes === "") ||
  token === "none";
export const sameCheckedPlan = () =>
  membership !== "included" || actualCodes !== "" || token === "pending" || token === "same";
export const correctReview = () =>
  membership === "pending" ||
  review === "pending" ||
  review === (membership === "omitted" ? "not_checked" : actualCodes === "" ? "ready" : "failed");
