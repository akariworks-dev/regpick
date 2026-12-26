import { ownership } from "../probes/ownership.js";

// Whole files have one possible owner. Shared members start with two.
// Removing the first owner must carry the management bit to the survivor.
let resource: "none" | "file" | "css" | "json" = "none";
let owners = 0;
let local: "clean" | "edited" | "formatted" | "missing" = "clean";
let managed = false;
let projectOwned = false;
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

export function keepLocal() {
  if (owners !== 1 || local !== "edited" || resource === "none" || resource === "file") return;
  managed = ownership[resource].keepLocal;
  projectOwned = true;
}

export function release() {
  if (!owners || resource === "none" || resource === "file") return;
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
  if (fileEvidence === "unknown" || fileEvidence === "unread") return action === "keep_unknown";
  return action === "invalid";
}

export const retainedMemberSurvives = () => !deleted || owners === 0;
export const localMemberSurvives = () => !deleted || (!projectOwned && local === "clean");
export const managementStaysReleased = () => !projectOwned || !managed;
export const intactLastMemberRemoved = () =>
  resource === "none" ||
  resource === "file" ||
  owners > 0 ||
  projectOwned ||
  local !== "clean" ||
  deleted;
