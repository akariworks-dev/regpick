import { packages } from "../probes/packages.js";

// a needs 1 || 2, b needs 2 || 3 and c needs 1 || 3. Only b needs the
// package at runtime. Every pair works in an empty project, never all three.
type Manifest = "empty" | "one" | "two" | "three";
type Owner = "a" | "b" | "c";
let manifest: Manifest | "unset" = "unset";
let a = false;
let b = false;
let c = false;
let requested: Owner | "none" = "none";
let outcome: "idle" | "blocked" | "keep" | "dev" | "runtime" = "idle";
let majors = "";

export function configure(kind: Manifest) {
  if (manifest === "unset") manifest = kind;
}

function owns(owner: Owner) {
  return owner === "a" ? a : owner === "b" ? b : c;
}

// A rejected request leaves its component outside the installed set.
function wantsA() {
  return a || requested === "a";
}
function wantsB() {
  return b || requested === "b";
}
function wantsC() {
  return c || requested === "c";
}

function selection() {
  if (wantsA() && wantsB()) return wantsC() ? "abc" : "ab";
  if (wantsA()) return wantsC() ? "ac" : "a";
  if (wantsB()) return wantsC() ? "bc" : "b";
  return "c";
}

export function add(owner: Owner) {
  if (manifest === "unset" || owns(owner)) return;
  requested = owner;
  const plan = packages[manifest][selection()];
  outcome = plan.outcome;
  majors = plan.majors;
  if (outcome === "blocked") return;
  if (owner === "a") a = true;
  if (owner === "b") b = true;
  if (owner === "c") c = true;
}

export function remove(owner: Owner) {
  if (!owns(owner)) return;
  if (owner === "a") a = false;
  if (owner === "b") b = false;
  if (owner === "c") c = false;
  requested = "none";
  outcome = "idle";
  majors = "";
}

export const jointCompatibility = () =>
  manifest !== "empty" ||
  requested === "none" ||
  (outcome === "blocked") === (wantsA() && wantsB() && wantsC());

export function effectiveDeclaration() {
  if (manifest === "empty" || requested === "none") return true;
  const incompatible = manifest === "one" ? wantsB() : manifest === "two" ? wantsC() : wantsA();
  return outcome === (incompatible ? "blocked" : "keep");
}

function needsPackage() {
  return manifest === "empty" && requested !== "none" && !(wantsA() && wantsB() && wantsC());
}

export const packageSection = () => !needsPackage() || outcome === (wantsB() ? "runtime" : "dev");

// Each owner independently excludes one major. Compare the offered range
// at sample versions with the intersection of all requested requirements.
export function sharedRange() {
  if (!needsPackage()) return true;
  if (wantsA()) return majors === (wantsB() ? "2" : wantsC() ? "1" : "12");
  if (wantsB()) return majors === (wantsC() ? "3" : "23");
  return majors === "13";
}
