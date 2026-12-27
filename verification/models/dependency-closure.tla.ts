import { closure } from "../probes/dependency-closure.js";

type Graph = "healthy" | "cycle" | "missing" | "foreign" | "unknown" | "ambiguous";
type Choice = "refresh" | "exclude" | "skip" | "local";
let graph: Graph | "none" = "none";
let selection: Choice | "none" = "none";
let outcome = "waiting";
let reviewed = true;
let untouched = true;
let independent = false;
let root = false;
let dependency = false;
let keptRoot = false;
let keptDependency = false;
let preserved = true;

export function install(previous: Graph) {
  if (graph === "none") graph = previous;
}
export function review(choice: Choice) {
  if (graph === "none" || selection !== "none") return;
  selection = choice;
  reviewed = closure[graph][choice].reviewed;
}
export function finish() {
  if (selection === "none" || outcome !== "waiting") return;
  const result = closure[graph][selection];
  outcome = result.outcome;
  untouched = result.untouched;
  independent = result.independent;
  root = result.root;
  dependency = result.dependency;
  keptRoot = result.keptRoot;
  keptDependency = result.keptDependency;
  preserved = result.preserved;
}

export const readOnlyReview = () => reviewed;
export const mixedCycle = () =>
  outcome === "waiting" || selection !== "exclude" || graph !== "cycle" || outcome === "cycle";
export const sameRegistry = () =>
  outcome === "waiting" ||
  selection !== "exclude" ||
  (graph !== "missing" && graph !== "foreign") ||
  outcome === "missing";
export const knownEdges = () =>
  outcome === "waiting" || selection !== "exclude" || graph !== "unknown" || outcome === "unknown";
export const uniqueSource = () =>
  outcome === "waiting" ||
  selection !== "exclude" ||
  graph !== "ambiguous" ||
  outcome === "ambiguous";
export const rejectedBatch = () => outcome === "waiting" || outcome === "applied" || untouched;
export const independentRoot = () =>
  outcome === "waiting" ||
  (selection === "exclude" && graph !== "healthy") ||
  (outcome === "applied" && independent);
export const skipConsumers = () =>
  outcome !== "applied" || selection !== "skip" || (keptRoot && keptDependency);
export const retainedVersion = () =>
  outcome !== "applied" || selection !== "exclude" || (root && keptDependency);
export const newEdges = () =>
  outcome !== "applied" ||
  (selection !== "refresh" && selection !== "local") ||
  (root && dependency);
export const preserveLeaf = () => preserved;
