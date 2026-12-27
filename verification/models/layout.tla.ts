import { layout } from "../probes/layout.js";

type Position = "parent" | "child";
type Request = "add" | "update" | "alias" | "joint" | "move" | "neighbor" | "document" | "track";
let position: Position | "none" = "none";
let missing = false;
let released = false;
let operation: Request | "none" = "none";
let result = "pending";

// The first path is either a file or a nested file. A joint update proposes
// both paths at once. The other histories start with a missing owned target.
export function install(value: Position) {
  if (position === "none") position = value;
}
export function unlink() {
  if (position !== "none" && operation === "none") missing = true;
}
export function removeOwner() {
  if (missing && operation === "none") released = true;
}
export function request(value: Request) {
  if (position === "none" || operation !== "none") return;
  if (value === "joint" ? missing : !missing) return;
  if (released && value !== "add") return;
  if (value === "track" && position === "child") return;
  operation = value;
}
export function review() {
  if (position !== "none" && operation !== "none" && result === "pending")
    result = layout[position][released ? "release" : operation];
}
export const retainedFile = () =>
  result === "pending" ||
  released ||
  (operation !== "add" && operation !== "update") ||
  result === "rejected";
export const physicalAlias = () =>
  result === "pending" || operation !== "alias" || result === "rejected";
export const bothSources = () =>
  result === "pending" || operation !== "joint" || result === "rejected";
export const sharedDocument = () =>
  result === "pending" || operation !== "document" || result === "rejected";
export const noTrackingCollision = () =>
  result === "pending" || operation !== "track" || result === "rejected";
export const separatePaths = () =>
  result === "pending" || operation !== "neighbor" || result === "ready";
export const detachedPath = () =>
  result === "pending" || (operation !== "move" && !released) || result === "ready";
