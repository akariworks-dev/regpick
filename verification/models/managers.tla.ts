import { managers } from "../probes/managers.js";

type Mode = "auto" | "existing" | "explicit" | "offline" | "satisfied";
type Marker = "yarn" | "pnpm" | "bun" | "binary" | "team";
type Placement = "root" | "nested" | "skipped";
let mode: Mode | "none" = "none";
let marker: Marker | "none" = "none";
let placement: Placement | "none" = "none";
let result = "";

export function configure(value: Mode) {
  if (mode === "none") mode = value;
}

export function offer(value: Marker) {
  if (mode !== "none" && marker === "none") marker = value;
}

export function select(value: Placement) {
  if (marker === "none" || placement !== "none") return;
  placement = value;
  result = managers[mode][marker][value];
}

export const plannedLockfile = () =>
  mode !== "auto" || placement !== "root" || result === (marker === "binary" ? "bun" : marker);
export const otherFilesIgnored = () =>
  mode !== "auto" || placement === "root" || placement === "none" || result === "npm";
// Custom detectors precede built-ins. An existing npm lockfile wins
// over other built-ins in their normal detection order.
export const detectionOrder = () =>
  mode !== "existing" ||
  placement === "none" ||
  result === (placement === "root" && marker === "team" ? "team" : "npm");
export const explicitManager = () =>
  mode !== "explicit" || placement === "none" || result === "pnpm";
export const offlineDefers = () =>
  mode !== "offline" || placement === "none" || result === "offline";
export const declaredNeedsNoCommand = () =>
  mode !== "satisfied" || placement === "none" || result === "none";
