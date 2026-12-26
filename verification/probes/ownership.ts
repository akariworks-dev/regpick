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
import { planFileRemoval } from "../../src/engine/resourcePlan.js";

// Owner keys, not display names. Include invalid transitions at the engine
// boundary even when the planner would normally reject them earlier.
const claim = { owner: "button", hash: "base" };
const other = { ...claim, owner: "button#2" };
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

function members(managed: boolean, operation: "shared" | "last" | "resolve") {
  const component = (name: string, value: number): InstalledComponent => ({
    name,
    files: [],
    installedAt: "",
    cssVariables: [
      { path: "ui.css", selector: ":root", name: "--gap", value: `${value}px`, managed },
    ],
    jsonProperties: [{ path: "ui.json", pointer: "/gap", value, managed }],
  });
  const a = component("a", 8);
  const previous: ProjectState["components"] =
    operation === "shared" ? { a, b: component("b", 8) } : { a };
  const next: ProjectState["components"] =
    operation === "last" ? {} : { a: operation === "resolve" ? component("a", 10) : a };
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

function member(kind: Kind) {
  const decision = resolveMember(
    members(true, "resolve")[kind],
    kind === "css" ? "--gap: 9px;" : "9",
    "local",
  );
  assert.equal(decision.action, "keep_modified");
  return {
    keepLocal: decision.managed,
    managed: { shared: release(kind, true, "shared"), last: release(kind, true, "last") },
    unmanaged: { shared: release(kind, false, "shared"), last: release(kind, false, "last") },
  };
}

export const ownership = {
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
