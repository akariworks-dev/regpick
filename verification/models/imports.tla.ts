import { imports } from "../probes/imports.js";

type Reference =
  | "current"
  | "short"
  | "parent"
  | "root"
  | "nested"
  | "trailing"
  | "dotted"
  | "repeated";
type Provider = "project" | "catalog" | "neighbor";
let reference: Reference | "none" = "none";
let provider: Provider | "missing" | "declared" = "missing";
let validation = "pending";
let plan = "pending";

// Registry validation and consumer planning can run in either order. The
// catalog can acquire an index before its consumer declares the dependency.
export function refer(value: Reference) {
  if (reference === "none") reference = value;
}
export function supply(value: Provider) {
  if (reference === "none" || provider !== "missing") return;
  provider = value;
  validation = "pending";
  plan = "pending";
}
export function declareDependency() {
  if (provider !== "catalog") return;
  provider = "declared";
  validation = "pending";
  plan = "pending";
}
export function validate() {
  if (reference !== "none") validation = imports[reference][provider].catalog;
}
export function preview() {
  if (reference !== "none") plan = imports[reference][provider].plan;
}
export const selfContained = () =>
  validation === "pending" ||
  (provider !== "missing" && provider !== "project") ||
  validation === "missing";
export const nameProvider = () =>
  validation === "pending" || provider !== "catalog" || validation === "hint";
export const plannedIndex = () =>
  validation === "pending" || provider !== "declared" || validation === "ok";
export const missingIndex = () =>
  plan === "pending" || (provider !== "missing" && provider !== "catalog") || plan === "error";
export const localIndex = () => plan === "pending" || provider !== "project" || plan === "ready";
export const requiredIndex = () =>
  plan === "pending" || provider !== "declared" || plan === "ready";
export const directoryOnly = () =>
  provider !== "neighbor" ||
  ((validation === "pending" || validation === "missing") &&
    (plan === "pending" || plan === "error"));
