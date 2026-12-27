import { fullProposal } from "@/domain/models/state.js";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { indexResources } from "@/domain/resources.js";
import type { InstalledComponent, ProjectState } from "@/domain/models/state.js";
import { componentsSource } from "@/domain/namespaces.js";
import { checkResourceAccess, ownershipConflict, resourcePaths } from "../ownership.js";

const state = (components: ProjectState["components"]): ProjectState => ({
  components,
});
const file = (path: string): InstalledComponent => ({
  name: "button",
  installedAt: "",
  files: [{ path }],
});
const tokens: InstalledComponent = {
  name: "tokens",
  installedAt: "",
  files: [],
  cssVariables: [
    { path: "globals.css", selector: ":root", name: "--gap", value: "1px", managed: true },
    { path: "globals.css", selector: ".dark", name: "--gap", value: "2px", managed: true },
  ],
  dependencies: ["globals.css", "@team/kit"],
};

it("checks each stylesheet once and keeps package names out of file ownership", () => {
  const snapshot = state({ a: tokens, b: tokens });
  const index = indexResources(fullProposal(snapshot));
  expect([...resourcePaths(index)]).toEqual(["globals.css"]);
  expect(ownershipConflict(index, new Map())).toMatchObject({
    message: expect.stringContaining("Missing physical destination"),
  });
  expect(ownershipConflict(index, new Map([["globals.css", "/src/globals.css"]]))).toBeUndefined();
});

it("checks physical aliases and refuses a transfer from an owner leaving in the same plan", () => {
  const locations = new Map([
    ["first", "/src/file"],
    ["alias", "/src/file"],
  ]);
  const before = state({ button: file("first") });
  const next = state({ card: file("alias") });
  expect(
    ownershipConflict(indexResources(fullProposal(before, next)), locations)?.message,
  ).toContain("already owned by button");
  expect(
    ownershipConflict(
      indexResources(fullProposal(before, state({ button: file("first") }))),
      locations,
    ),
  ).toBeUndefined();
});

it("checks both directions of whole-file and fragment collisions", () => {
  const locations = new Map([
    ["globals.css", "/src/globals.css"],
    ["alias", "/src/globals.css"],
  ]);
  const full = state({ theme: file("alias") });
  const parts = state({ theme: tokens });
  for (const index of [
    indexResources(fullProposal(full, parts)),
    indexResources(fullProposal(parts, full)),
  ])
    expect(ownershipConflict(index, locations)?.message).toContain("entire file is owned by theme");
});

it("rejects duplicated claims from one file owner and aliases across snapshots", () => {
  const locations = new Map([
    ["first", "/app/file"],
    ["alias", "/app/file"],
  ]);
  const duplicate = state({
    card: { name: "card", installedAt: "", files: [{ path: "first" }, { path: "first" }] },
  });
  expect(ownershipConflict(indexResources(fullProposal(duplicate)), locations)?.message).toContain(
    "Multiple registry files",
  );
  const index = indexResources(
    fullProposal(state({ card: file("first") }), state({ card: file("alias") })),
  );
  expect(ownershipConflict(index, locations)?.message).toContain("Multiple resource paths");
});

it("rejects shared documents reached under two logical names", () => {
  const alias = {
    ...tokens,
    cssVariables: tokens.cssVariables!.map((v) => ({ ...v, path: "alias.css" })),
  };
  const locations = new Map([
    ["globals.css", "/src/globals.css"],
    ["alias.css", "/src/globals.css"],
  ]);
  for (const [before, after] of [
    [state({ a: tokens }), state({ a: alias })],
    [state({}), state({ a: tokens, b: alias })],
  ])
    expect(
      ownershipConflict(indexResources(fullProposal(before, after)), locations)?.message,
    ).toContain("Multiple resource paths");
});

it("checks stylesheet consent using each claim's own source on both sides", () => {
  const shadcn = state({ button: { ...tokens, source: componentsSource } });
  const mixed = state({ ...shadcn.components, "button#2": { ...tokens, source: "native.json" } });
  expect(checkResourceAccess(indexResources(fullProposal(shadcn)), {})).toBeUndefined();
  for (const proposal of [fullProposal(shadcn, mixed), fullProposal(mixed, shadcn)]) {
    const resources = indexResources(proposal);
    expect(checkResourceAccess(resources, {})?.message).toContain("install.cssTargets");
    expect(checkResourceAccess(resources, { cssTargets: ["globals.css"] })).toBeUndefined();
  }
});

it("keeps retained document paths out of the directory tree in either order", () => {
  const document = state({ theme: tokens });
  const full = state({ theme: tokens, card: file("card") });
  for (const [sheet, card] of [
    ["slot", "slot/nested/card.ts"],
    ["slot/nested/globals.css", "slot"],
  ]) {
    const locations = new Map([
      ["globals.css", resolve(sheet)],
      ["card", resolve(card)],
    ]);
    expect(
      ownershipConflict(indexResources(fullProposal(document, full)), locations)?.message,
    ).toContain("also required as a directory");
    // Removing the conflicting owner makes the remaining layout valid again.
    expect(
      ownershipConflict(indexResources(fullProposal(full, document)), locations),
    ).toBeUndefined();
  }
});
