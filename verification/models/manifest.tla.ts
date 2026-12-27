import { manifests } from "../probes/manifest.js";

// setup writes the root package.json. An active consumer needs shared@1.
// An existing declaration may change even if the consumer isn't selected.
type Version = "empty" | "one" | "two";
type Write = "create" | "local" | "registry" | "update" | "merge" | "retained";
let before: Version | "none" = "none";
let incoming: Version | "none" = "none";
let choice: Write | "alone" | "together" | "none" = "none";
let result = "none";

export function start(version: Version) {
  if (before === "none") before = version;
}

export function offer(version: Version) {
  if (before !== "none" && incoming === "none" && choice === "none") incoming = version;
}

export function select(action: Write) {
  if (incoming === "none" || choice !== "none") return;
  if (action === "create" && before !== "empty") return;
  if (action === "retained" && before !== "one") return;
  choice = action;
  result = manifests[before][incoming][action];
}

export function remove(scope: "alone" | "together") {
  if (before !== "one" || incoming !== "none" || choice !== "none") return;
  choice = scope;
  result = manifests.one.none[scope];
}

function expected(version: Version | "none") {
  return version === "empty" ? "install" : version === "one" ? "accept" : "block";
}

export const createdManifest = () => choice !== "create" || result === expected(incoming);
export const registryResolution = () => choice !== "registry" || result === expected(incoming);
export const localResolution = () => choice !== "local" || result === expected(before);
export const updatedManifest = () => choice !== "update" || result === expected(incoming);
export const mergedDeclarations = () => choice !== "merge" || result === expected(before);
export const retainedRequirements = () =>
  choice !== "retained" || result === (incoming === "one" ? "accept" : "block");
export const removalKeepsRequirements = () => choice !== "alone" || result === "block";
export const jointRemovalAllowed = () => choice !== "together" || result === "accept";
