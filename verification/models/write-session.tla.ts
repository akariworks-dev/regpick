import { session } from "../probes/session.js";

// A reviewed plan belongs to A. B can try to acquire before or after a
// displacement. Authorization at admission does not survive later lock loss.
let stage: "review" | "ready" | "paused" | "blocked" | "published" = "review";
let lock: "original" | "lostMarker" | "vacant" | "replacement" = "original";
let pending = false;
let revised = false;
let edited = false;
let contender = false;
let peerWrote = false;

export function leaveJournal() {
  if (stage === "review") pending = true;
}

export function reviseLockfile() {
  if (stage === "review") revised = true;
}

export function admit() {
  if (stage !== "review" || lock !== "original") return;
  const idle = pending ? session.pending : session.idle;
  const matches = revised ? session.revised : session.unchanged;
  stage = idle && matches ? "ready" : "blocked";
}

export function edit() {
  if (stage === "review" || stage === "ready") edited = true;
}

export function loseLock(markerOnly: boolean) {
  if (stage === "ready" && lock === "original") lock = markerOnly ? "lostMarker" : "vacant";
}

export function compete() {
  if (stage === "paused") peerWrote = session.peerWrote;
  if (stage !== "ready") return;
  if (lock === "original") contender = session.contended || session.peerEntered;
  if (lock === "vacant" && session.vacant) {
    lock = "replacement";
    contender = true;
  }
}

// A voluntarily releases the lock, B writes and exits, then A starts
// another session using the original approval for the same target.
export function pause() {
  if (stage !== "ready" || lock !== "original" || edited) return;
  stage = "paused";
  lock = "vacant";
}

export function retry() {
  if (stage !== "paused" || !peerWrote) return;
  lock = "original";
  stage = session.staleAfterPeer ? "published" : "blocked";
}

export function publish() {
  if (stage !== "ready") return;
  const authorized =
    lock === "original" ||
    (lock === "vacant" && session.missing) ||
    (lock === "lostMarker" && session.markerLost) ||
    (lock === "replacement" && session.replaced);
  const matches = edited ? session.stale : session.fresh;
  stage = authorized && matches ? "published" : "blocked";
}

export const exclusiveSession = () => !(lock === "original" && contender);
export const pendingStopsApproval = () => !pending || stage === "review" || stage === "blocked";
export const reviewedRevisionOnly = () => !revised || stage === "review" || stage === "blocked";
export const currentOwnerOnly = () => stage !== "published" || lock === "original";
export const approvedBytesOnly = () => stage !== "published" || !edited;
export const peerWriteSurvives = () => !peerWrote || stage !== "published";
