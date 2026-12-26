import assert from "node:assert/strict";
import { ValidationError } from "../../src/core/errors.js";
import {
  fullProposal,
  type InstalledComponent,
  type ProjectState,
} from "../../src/domain/models/state.js";
import { indexResources, type FileResource } from "../../src/domain/resources.js";
import { decideCss } from "../../src/engine/css.js";
import { decideProperty } from "../../src/engine/jsonProperties.js";
import { resolveMember } from "../../src/engine/members.js";
import { ownershipConflict } from "../../src/engine/ownership.js";
import { planFileRemoval } from "../../src/engine/resourcePlan.js";

// Owner keys, not display names. Include invalid transitions at the engine
// boundary even when the planner would normally reject them earlier.
const claim = { owner: "button", hash: "base" };
const other = { ...claim, owner: "button#2" };

// Two lockfile keys have the same display name. Exercise the real index
// builder as well as conflict detection across both sides of an update.
function updates(previous?: string) {
  const state = (key?: string, path = "button.ts"): ProjectState => ({
    components: key
      ? { [key]: { name: "button", installedAt: "", files: [{ path, hash: "base" }] } }
      : {},
  });
  const locations = new Map([
    ["button.ts", "/project/button.ts"],
    ["alias.ts", "/project/button.ts"],
  ]);
  const allowed = (key?: string, path?: string) => {
    const index = indexResources(fullProposal(state(previous), state(key, path)));
    const conflict = ownershipConflict(index, locations);
    if (conflict) assert.match(conflict.message, /already owned by|multiple resource paths/i);
    return !conflict;
  };
  return {
    none: allowed(),
    first: allowed(claim.owner),
    second: allowed(other.owner),
    alias: allowed(previous, "alias.ts"),
  };
}

function file(localHash: string | null | undefined, change: Partial<FileResource> = {}) {
  const resource: FileResource = {
    kind: "file",
    path: "button.ts",
    previous: [claim],
    next: [],
    affected: true,
    ...change,
  };
  const result = planFileRemoval(
    new Map([[resource.path, resource]]),
    resource.path,
    claim.owner,
    localHash,
  );
  if (result instanceof ValidationError) return "invalid";
  if (result.action === "delete") assert.equal(result.before, localHash);
  return result.action;
}

function members(managed: boolean, operation: "shared" | "last" | "resolveOne" | "resolveBoth") {
  const component = (name: string, value: number): InstalledComponent => ({
    name,
    files: [],
    installedAt: "",
    cssVariables: [
      { path: "ui.css", selector: ":root", name: "--gap", value: `${value}px`, managed },
    ],
    jsonProperties: [{ path: "ui.json", pointer: "/gap", value, managed }],
  });
  const claims = (both: boolean, value: number): ProjectState["components"] =>
    both ? { a: component("a", value), b: component("b", value) } : { a: component("a", value) };
  const previous = claims(operation === "shared" || operation === "resolveBoth", 8);
  const next =
    operation === "last"
      ? {}
      : claims(operation === "resolveBoth", operation === "shared" ? 8 : 10);
  const index = indexResources(fullProposal({ components: previous }, { components: next }));
  const [css] = index.variables.values();
  const [json] = index.properties.values();
  return { css, json };
}

type Kind = "css" | "json";
function release(kind: Kind, managed: boolean, operation: "shared" | "last") {
  const resource = members(managed, operation)[kind];
  function decide(local: "clean" | "edited" | "formatted" | "missing") {
    const value = local === "edited" ? 9 : 8;
    const css = {
      raw: local === "formatted" ? "--gap:8px;" : `--gap: ${value}px;`,
      value: `${value}px`,
      important: false,
    };
    const json = { raw: local === "formatted" ? "8.0" : String(value), value };
    const result =
      resource.kind === "css-variable"
        ? decideCss(resource, local === "missing" ? undefined : css)
        : decideProperty(resource, local === "missing" ? undefined : json);
    if (result instanceof ValidationError) throw result;
    assert.deepEqual(result.owners, operation === "shared" ? ["a"] : []);
    assert(result.action !== "replace" && result.action !== "create", "Removal wrote a member");
    return { action: result.action, managed: result.managed };
  }
  return {
    clean: decide("clean"),
    edited: decide("edited"),
    formatted: decide("formatted"),
    missing: decide("missing"),
  };
}

function resolution(kind: Kind, managed: boolean, operation: "resolveOne" | "resolveBoth") {
  const resource = members(managed, operation)[kind];
  const owners = operation === "resolveBoth" ? ["a", "b"] : ["a"];
  function decide(raw: string | undefined): Record<"local" | "registry", boolean> {
    const local = resolveMember(resource, raw, "local");
    const registry = resolveMember(resource, raw, "registry");
    assert.equal(local.action, "keep_modified");
    assert.equal(registry.action, raw === undefined ? "create" : "replace");
    assert.deepEqual(local.owners, owners);
    assert.deepEqual(registry.owners, owners);
    return { local: local.managed, registry: registry.managed };
  }
  return {
    edited: decide(kind === "css" ? "--gap: 9px;" : "9"),
    formatted: decide(kind === "css" ? "--gap:8px;" : "8.0"),
    missing: decide(undefined),
  };
}

function member(kind: Kind) {
  const policy = (managed: boolean) => ({
    shared: release(kind, managed, "shared"),
    last: release(kind, managed, "last"),
    resolveOne: resolution(kind, managed, "resolveOne"),
    resolveBoth: resolution(kind, managed, "resolveBoth"),
  });
  return {
    managed: policy(true),
    unmanaged: policy(false),
  };
}

export const ownership = {
  updates: { none: updates(), first: updates(claim.owner), second: updates(other.owner) },
  file: {
    clean: file("base"),
    edited: file("edit"),
    missing: file(null),
    unknown: file("base", { previous: [{ ...claim, hash: undefined }] }),
    unread: file(undefined),
    unowned: file("base", { previous: [] }),
    wrongOwner: file("base", { previous: [other] }),
    retained: file("base", { next: [claim] }),
    transfer: file("base", { next: [other] }),
    duplicate: file("base", { previous: [claim, other] }),
    unaffected: file("base", { affected: false }),
  },
  css: member("css"),
  json: member("json"),
};
