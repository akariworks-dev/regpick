import { merge } from "../probes/merge.js";

// Two equally short histories can produce byte-identical revisions. A or B
// denotes one complete line. Indices below are one-based within the block.
//   BABAA  -> AABABA keeps old 2345 at 1346, or old 1234 at 3456.
//   AABAAA -> BAABA  keeps old 1234 at 2345, or old 3456 at 1235.
// The other side edits old line 2, or a distant header or footer.
type History = "early" | "late" | "retained" | "removed" | "unique";
type Target = "header" | "middle" | "footer";
let history: History | "none" = "none";
let target: Target | "none" = "none";
let editor: "local" | "registry" | "none" = "none";
let result = "pending";

export function revise(kind: History) {
  if (history === "none") history = kind;
}

export function edit(line: Target) {
  if (target === "none") target = line;
}

function revision() {
  if (history === "early" || history === "late") return "shift";
  if (history === "retained" || history === "removed") return "loss";
  return "unique";
}

export function combine(side: "local" | "registry") {
  if (target === "none" || history === "none" || editor !== "none") return;
  editor = side;
  result = merge[revision()][side][target];
}

export const independentLinesMerge = () =>
  editor === "none" || target === "middle" || result === target;

// A unique insertion before the block moves the edited line to position 3.
export const uniqueShiftMerges = () =>
  editor === "none" || history !== "unique" || target !== "middle" || result === "third";

export function noRelocation() {
  if (editor === "none" || target !== "middle" || result === "overlap") return true;
  if (history === "early") return result === "first";
  if (history === "late") return result === "fourth";
  if (history === "retained") return result === "third";
  return true;
}

export const noResurrection = () =>
  editor === "none" || history !== "removed" || target !== "middle" || result === "overlap";
