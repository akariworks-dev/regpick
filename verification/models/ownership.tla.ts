import { ownership } from "../probes/ownership.js";

// Whole files have one possible owner. Shared members start with two.
// Removing the first owner must carry the management bit to the survivor.
let resource: "none" | "file" | "css" | "json" | "update" = "none";
let owners = 0;
let local: "clean" | "edited" | "formatted" | "missing" = "clean";
let managed = false;
let projectOwned = false;
let choice: "none" | "local" | "registry" = "none";
let deleted = false;
type Evidence =
  | "clean"
  | "edited"
  | "missing"
  | "unknown"
  | "unread"
  | "unowned"
  | "wrongOwner"
  | "retained"
  | "transfer"
  | "duplicate"
  | "unaffected";
let fileEvidence: Evidence = "clean";

type Owner = "none" | "first" | "second";
type Request = Owner | "alias";
let holder: Owner = "none";
let before: Owner = "none";
let released: Owner = "none";
let requested: Request = "none";
let accepted = false;

// A rejected proposal leaves the current owner in place. Switching
// components is legal only through an intervening committed release.
export function updateFile(target: Request) {
  if (resource !== "none" && resource !== "update") return;
  if (holder === "none" && (target === "none" || target === "alias")) return;
  resource = "update";
  before = holder;
  requested = target;
  accepted = ownership.updates[holder][target];
  if (!accepted || target === "alias") return;
  if (target === "none") released = holder;
  holder = target;
}

function permitted() {
  return (
    requested !== "alias" && (before === "none" || requested === "none" || requested === before)
  );
}

export const noImplicitTransfer = () => (accepted ? permitted() : holder === before);
export const validUpdateAccepted = () =>
  resource !== "update" ||
  !permitted() ||
  (accepted && holder === requested && (requested !== "none" || released === before));

export function removeFile(evidence: Evidence) {
  if (resource !== "none") return;
  resource = "file";
  fileEvidence = evidence;
}

export function share(kind: "css" | "json", installed: boolean) {
  if (resource !== "none") return;
  resource = kind;
  owners = 2;
  managed = installed;
  projectOwned = !installed;
}

export function change(text: "clean" | "edited" | "formatted" | "missing") {
  if (owners > 0) local = text;
}

// Review a single upstream change, either before or after the first release.
// The choice applies to every owner, even for a missing local value.
export function resolve(answer: "local" | "registry") {
  if (!owners || choice !== "none" || local === "clean") return;
  if (resource !== "css" && resource !== "json") return;
  const policy = ownership[resource][managed ? "managed" : "unmanaged"];
  managed = policy[owners === 2 ? "resolveBoth" : "resolveOne"][local][answer];
  choice = answer;
  projectOwned = answer === "local";
  if (answer === "registry") local = "clean";
}

export function release() {
  if (!owners || (resource !== "css" && resource !== "json")) return;
  const policy = ownership[resource][managed ? "managed" : "unmanaged"];
  const decision = policy[owners === 2 ? "shared" : "last"][local];
  deleted = decision.action === "delete";
  managed = decision.managed;
  owners--;
}

export function verifiedFileOnly() {
  if (resource !== "file") return true;
  const action = ownership.file[fileEvidence];
  if (fileEvidence === "clean") return action === "delete";
  if (fileEvidence === "edited") return action === "keep_modified";
  if (fileEvidence === "missing") return action === "missing";
  if (fileEvidence === "unknown") return action === "keep_unknown";
  // A read failure is returned to the caller before any removal can be planned.
  if (fileEvidence === "unread") return action === "refused";
  return action === "invalid";
}

export const retainedMemberSurvives = () => !deleted || owners === 0;
export const localMemberSurvives = () => !deleted || (!projectOwned && local === "clean");
export const managementStaysReleased = () => !projectOwned || !managed;
export const registryChoiceManaged = () => choice !== "registry" || !owners || managed;
export const intactLastMemberRemoved = () =>
  (resource !== "css" && resource !== "json") ||
  owners > 0 ||
  projectOwned ||
  local !== "clean" ||
  deleted;
