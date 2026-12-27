import { portable } from "../probes/portable.js";

// A partial add skips a file already on disk and installs a new sibling.
// The old path may be unmanaged, private, portable, or lack a legacy hash.
type Origin = "local" | "private" | "portable" | "unknown";
type Request = "ordinary" | "convert" | "same";
let origin: Origin | "none" = "none";
let damage: "none" | "missing" | "corrupt" = "none";
let request: Request | "none" = "none";
let accepted = false;

export function start(kind: Origin) {
  if (origin === "none") origin = kind;
}

export function damageBase(kind: "missing" | "corrupt") {
  if (origin === "portable" && request === "none" && damage === "none") damage = kind;
}

// "same" supplies the old hash through a separately approved sibling.
// Skipping a file never authorizes reading its local bytes as an original.
export function offer(kind: Request) {
  if (origin === "none" || request !== "none") return;
  request = kind;
  const evidence = damage === "none" ? origin : damage;
  accepted = portable[evidence][kind];
}

export const privateAndLocalAllowed = () =>
  request === "none" ||
  (origin !== "local" && (request !== "ordinary" || origin === "portable")) ||
  accepted;

export const verifiedBaseUsable = () =>
  request === "none" || origin !== "portable" || damage !== "none" || accepted;

export const noIncompleteConversion = () =>
  request !== "convert" || (origin !== "private" && origin !== "unknown") || !accepted;

export const damagedBaseBlocks = () =>
  request === "none" ||
  damage === "none" ||
  (damage === "missing" && request === "same") ||
  !accepted;

export const identicalOriginalReusable = () =>
  request !== "same" || damage === "corrupt" || accepted === (origin !== "unknown");
