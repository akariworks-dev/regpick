import { overlay } from "../probes/overlay.js";

type Location = "real" | "linked" | "other";
type Change = "break" | "repair" | "create" | "root";
let destination: Location | "none" = "none";
let consumer: Location | "none" = "none";
let change: Change | "none" = "none";
let preview = "pending";
let joint = "pending";
let actual = "pending";
let codes = "";
let expected = "";

// The app imports the file or includes it as a root via any directory name.
// Preview the existing app and a joint write in either order. The independent
// compiler observes the real installation, even when the preview failed.
export function writeVia(value: Location) {
  if (destination === "none") destination = value;
}
export function readVia(value: Location) {
  if (consumer === "none") consumer = value;
}
export function propose(value: Change) {
  if (destination !== "none" && consumer !== "none" && change === "none") change = value;
}
export function typecheck() {
  if (change === "none" || preview !== "pending") return;
  preview = overlay[destination][consumer][change].preview;
  codes = overlay[destination][consumer][change].codes;
}
export function planTogether() {
  if (change !== "none" && actual === "pending")
    joint = overlay[destination][consumer][change].joint;
}
export function install() {
  if (preview === "pending" || actual !== "pending") return;
  actual = overlay[destination][consumer][change].actual;
  expected = overlay[destination][consumer][change].expected;
}
export const detectBreak = () => change !== "break" || actual !== "failed" || preview === "failed";
export const configuredRoot = () => change !== "root" || actual === "pending" || preview === actual;
export const seeRepair = () => change !== "repair" || actual !== "passed" || preview === "passed";
export const newDirectories = () =>
  change !== "create" || actual !== "passed" || preview === "passed";
export const diagnosticCodes = () =>
  actual === "pending" || preview !== actual || codes === expected;
export const plannedProvider = () => joint === "pending" || joint === "ready";
