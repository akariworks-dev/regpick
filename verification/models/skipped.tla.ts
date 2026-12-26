import { skipped } from "../probes/skipped.js";

// Start after keeping an untracked file in a partial installation.
// The registry can drop the target for one revision before offering it again.
type Command = "add" | "update";
type Request = Command | "overwriteAdd" | "overwriteUpdate";
let gap: Command | "direct" = "direct";
let missing = false;
let request: Request | "none" = "none";
let proposal = "none";

export function withdraw(command: Command) {
  if (gap === "direct" && !missing && request === "none") gap = command;
}

export function erase() {
  if (request === "none") missing = true;
}

export function offer(command: Request) {
  if (request !== "none") return;
  request = command;
  proposal = skipped[gap][missing ? "missing" : "present"][command];
}

export const rememberedExclusion = () => skipped[gap].excluded;
export const updatesLeaveSkipped = () =>
  (request !== "update" && request !== "overwriteUpdate") || proposal === "skip";
export const addRequiresConsent = () =>
  request !== "add" || proposal === (missing ? "skip" : "ask");
export const explicitAddResumes = () =>
  request !== "overwriteAdd" || proposal === (missing ? "create" : "replace");
