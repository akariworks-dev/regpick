import { publication } from "../probes/publication.js";

// A portable original can change independently of the source after saving.
// "retained" skips an edited tracked file while adding a different sibling.
type Operation = "add" | "update" | "retained" | "track";
let operation: Operation | "none" = "none";
let edit: "intact" | "missing" | "corrupt" | "journal" = "intact";
let stage: "saved" | "published" | "pending" | "stopped" | "recovered" = "saved";
let restored = false;

export function save(kind: Operation) {
  if (operation === "none") operation = kind;
}

export function change(kind: "missing" | "corrupt") {
  if (operation !== "none" && stage === "saved" && edit === "intact") edit = kind;
}

export function leaveJournal() {
  if (operation === "track" && stage === "saved" && edit === "intact") edit = "journal";
}

export function publish() {
  if (operation === "none" || stage !== "saved") return;
  const result = publication[operation][edit];
  stage = result.published ? "published" : result.pending ? "pending" : "stopped";
  if (stage === "stopped") restored = result.restored;
}

export function recover() {
  if (stage !== "pending") return;
  restored = publication[operation][edit].restored;
  stage = "recovered";
}

export const intactPublishes = () =>
  stage === "saved" || edit !== "intact" || stage === "published";
export const newOriginalRequired = () =>
  (operation !== "add" && operation !== "update") ||
  edit === "intact" ||
  stage === "saved" ||
  stage === "pending" ||
  stage === "recovered";
export const retainedOriginalRequired = () =>
  operation !== "retained" ||
  edit === "intact" ||
  stage === "saved" ||
  stage === "pending" ||
  stage === "recovered";
export const trackingNeedsOriginal = () =>
  operation !== "track" ||
  edit === "intact" ||
  edit === "journal" ||
  stage === "saved" ||
  (stage === "stopped" && restored);
export const trackingNeedsIdleProject = () =>
  edit !== "journal" || stage === "saved" || (stage === "stopped" && restored);
export const interruptedWritesRollBack = () => stage !== "recovered" || restored;
