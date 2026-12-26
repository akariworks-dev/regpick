import { review } from "../probes/review.js";

// Two roots share a dependency. Only card needs the conflicting part.
// Update can introduce part for the first time or revisit an installed part.
type Origin = "add" | "update" | "installed";
type Choice = "local" | "registry" | "skip";
type Order = "forward" | "reverse";
let origin: Origin | "none" = "none";
let group: Order | "none" = "none";
let left: Choice | "none" = "none";
let right: Choice | "none" = "none";
let part = false;
let card = false;
let extra = false;
let requested = false;
let shared = false;

export function start(kind: Origin) {
  if (origin === "none") origin = kind;
}

function done() {
  return left === "skip" || right === "skip" || (left !== "none" && right !== "none");
}

function selection() {
  if (group !== "none") return group;
  if (left === "skip" || right === "skip") return "skip";
  if (left === "registry") return right === "registry" ? "both" : "left";
  return right === "registry" ? "right" : "neither";
}

function observe() {
  const plan = review[origin][selection()];
  part = plan.part;
  card = plan.card;
  extra = plan.extra;
  requested = plan.requested;
  shared = plan.shared;
}

export function answer(file: "left" | "right", choice: Choice) {
  if (origin === "none" || group !== "none" || done()) return;
  if (file === "left" && left === "none") left = choice;
  if (file === "right" && right === "none") right = choice;
  if (done()) observe();
}

// A group may also contain a conflicting file of part's own new dependency.
// Keeping that file disqualifies part even if part was already installed.
export function keepGroup(order: Order) {
  if (origin === "none" || group !== "none" || left !== "none" || right !== "none") return;
  group = order;
  observe();
}

export const activeGroupsResolve = () =>
  group === "none" || (shared && !card && !part && !extra && !requested);

// An explicit skip cancels prior answers. Keeping both local files on an
// already installed component can still advance its comparison base.
function accepted() {
  if (left === "skip" || right === "skip") return false;
  return origin === "installed" || left === "registry" || right === "registry";
}

export const dependencyChoice = () => !done() || part === accepted();
export const consumerChoice = () => !done() || card === accepted();
export const onlyRequiredPackages = () =>
  !done() || (extra === accepted() && requested === accepted());
export const sharedBranchSurvives = () => !done() || shared;
