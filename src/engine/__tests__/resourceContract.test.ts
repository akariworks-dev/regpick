import { fullProposal } from "@/domain/models/state.js";
import { describe, expect, it } from "vitest";
import { computeHash } from "@/core/hash.js";
import { ValidationError } from "@/core/errors.js";
import { packageContext } from "@/domain/dependencies.js";
import type { InstalledComponent, ProjectState } from "@/domain/models/state.js";
import {
  indexResources,
  proposedOwners,
  type Resource,
  type ResourceIndex,
} from "@/domain/resources.js";
import { resourceHandlers } from "../handlers.js";

const owner = "button#2";
const file = {
  path: "button.ts",
  id: "/app/button.ts",
  content: "original",
  hash: computeHash("original"),
};
const item: InstalledComponent = {
  name: "button",
  installedAt: "",
  files: [{ path: file.path, hash: file.hash }],
  cssVariables: [{ path: "ui.css", selector: ":root", name: "--gap", value: "8px", managed: true }],
  jsonProperties: [{ path: "tokens.json", pointer: "/gap", value: 8, managed: true }],
  dependencies: ["tokens@^2"],
};
const state = (components: ProjectState["components"]): ProjectState => ({
  components,
});
const empty = state({});
const installed = state({ [owner]: item });
const another = state({ button: { ...item } });
const proposal = state({
  [owner]: {
    ...item,
    cssVariables: item.cssVariables?.map((v) => ({ ...v, managed: false })),
    jsonProperties: item.jsonProperties?.map((v) => ({ ...v, managed: false })),
  },
});

// The same ownership transitions have different legal outcomes. In particular
// a remaining owner blocks a file transfer, can share a document member and
// can still require an absent package.
const incoming = { ...file, content: "updated", hash: computeHash("updated") };
const update = indexResources(
  fullProposal(
    installed,
    state({
      [owner]: {
        ...item,
        files: [{ path: file.path, hash: incoming.hash }],
        cssVariables: item.cssVariables?.map((v) => ({ ...v, value: "12px" })),
        jsonProperties: item.jsonProperties?.map((v) => ({ ...v, value: 12 })),
        dependencies: ["tokens@^3"],
      },
    }),
  ),
);
const transitions = {
  update,
  conflictingUpdate: update,
  add: indexResources(fullProposal(empty, proposal)),
  unchanged: indexResources(fullProposal(installed)),
  release: indexResources(fullProposal(installed, empty)),
  editedRelease: indexResources(fullProposal(installed, empty)),
  otherOwner: indexResources(fullProposal(installed, another)),
};

type Transition = keyof typeof transitions;
function contract<R extends Resource, E, D extends { action: string }>(
  decide: (resource: R, evidence: E) => D | ValidationError,
  select: (index: ResourceIndex) => NoInfer<R>,
  cases: NoInfer<Record<Transition, readonly [E, D["action"] | "invalid"]>>,
) {
  return (name: string) => {
    describe(name, () => {
      for (const transition of Object.keys(transitions) as Transition[]) {
        it(transition + " is deterministic and leaves both inputs untouched", () => {
          const resource = select(transitions[transition]);
          expect(resource.kind).toBe(name);
          const [evidence, expected] = cases[transition];
          const original = structuredClone({ resource, evidence });
          const decision = decide(resource, evidence);
          expect({ resource, evidence }).toStrictEqual(original);
          const replay = decide(original.resource, original.evidence);
          if (decision instanceof ValidationError) {
            expect(expected).toBe("invalid");
            expect(replay).toBeInstanceOf(ValidationError);
            expect(replay).toMatchObject({ message: decision.message });
          } else {
            expect(decision.action).toBe(expected);
            expect(replay).toStrictEqual(decision);
          }
        });
      }
    });
  };
}
const sameFile = { operation: "remove", owner, localHash: file.hash } as const;
const css = { value: "8px", raw: "--gap: 8px;", important: false };
const json = { value: 8, raw: "8" };
const missing = packageContext(new Map());
const declared = packageContext(new Map([["tokens", "^2"]]));
// Extending the union requires a contract fixture and a mixed-project input.
const suites = {
  file: contract(resourceHandlers.file, (index) => index.files.get(file.path)!, {
    add: [
      {
        operation: "install",
        owner,
        file: { ...file, action: "create", before: { resolved: file.id, hash: null } },
      },
      "write",
    ],
    unchanged: [
      {
        operation: "install",
        owner,
        file: { ...file, action: "preserve", before: { resolved: file.id, hash: file.hash } },
      },
      "preserve",
    ],
    update: [
      {
        operation: "install",
        owner,
        file: { ...incoming, action: "replace", before: { resolved: file.id, hash: file.hash } },
      },
      "write",
    ],
    conflictingUpdate: [
      {
        operation: "install",
        owner,
        file: {
          ...incoming,
          action: "conflict",
          before: { resolved: file.id, hash: computeHash("local") },
        },
      },
      "preserve",
    ],
    release: [sameFile, "delete"],
    editedRelease: [{ ...sameFile, localHash: computeHash("local") }, "keep_modified"],
    otherOwner: [sameFile, "invalid"],
  }),
  "css-variable": contract(
    resourceHandlers["css-variable"],
    (index) => index.variables.values().next().value!,
    {
      add: [undefined, "create"],
      unchanged: [css, "preserve"],
      update: [css, "replace"],
      conflictingUpdate: [{ ...css, raw: "--gap: 9px;", value: "9px" }, "invalid"],
      release: [css, "delete"],
      editedRelease: [{ ...css, raw: "--gap:8px;" }, "keep_modified"],
      otherOwner: [css, "share"],
    },
  ),
  "json-property": contract(
    resourceHandlers["json-property"],
    (index) => index.properties.values().next().value!,
    {
      add: [undefined, "create"],
      unchanged: [json, "preserve"],
      update: [json, "replace"],
      conflictingUpdate: [{ raw: "9", value: 9 }, "invalid"],
      release: [json, "delete"],
      editedRelease: [{ ...json, raw: "8.0" }, "keep_modified"],
      otherOwner: [json, "share"],
    },
  ),
  package: contract(resourceHandlers.package, (index) => index.packages.get("tokens")!, {
    add: [missing, "install"],
    unchanged: [declared, "keep"],
    update: [missing, "install"],
    conflictingUpdate: [declared, "issue"],
    release: [declared, "keep"],
    editedRelease: [packageContext(new Map([["tokens", "^3"]])), "keep"],
    otherOwner: [missing, "install"],
  }),
} satisfies Record<Resource["kind"], (name: string) => void>;
for (const [kind, suite] of Object.entries(suites)) suite(kind);

it("does not grant deletion when source records change after indexing", () => {
  const stored = { path: file.path, hash: computeHash("different original") };
  const variable = {
    path: "ui.css",
    selector: ":root" as const,
    name: "--gap",
    value: "8px",
    managed: false,
  };
  const property = { path: "tokens.json", pointer: "/gap", value: 8, managed: false };
  const before = state({
    [owner]: { ...item, files: [stored], cssVariables: [variable], jsonProperties: [property] },
  });
  const release = indexResources(fullProposal(before, empty));
  stored.hash = file.hash;
  variable.managed = true;
  property.managed = true;
  expect
    .soft(resourceHandlers.file(release.files.get(file.path)!, sameFile))
    .toMatchObject({ action: "keep_modified" });
  expect
    .soft(resourceHandlers["css-variable"](release.variables.values().next().value!, css))
    .toMatchObject({ action: "keep_existing" });
  expect
    .soft(resourceHandlers["json-property"](release.properties.values().next().value!, json))
    .toMatchObject({ action: "keep_existing" });
});

it("keeps shared claims and package requirements of a same-named owner in another registry", () => {
  const first = { ...item, source: "one.json", files: [] };
  const second = { ...item, source: "two.json", files: [], devDependencies: ["tokens@^2"] };
  const before = state({ button: first, [owner]: second });
  const after = state({ [owner]: second });
  const index = indexResources({
    previous: before,
    next: after,
    changedOwners: new Map([["button", first]]),
  });
  for (const resource of [
    ...index.variables.values(),
    ...index.properties.values(),
    ...index.packages.values(),
  ]) {
    expect(proposedOwners(resource)).toEqual([owner]);
    expect(resource.affected).toBe(true);
  }
  expect(
    resourceHandlers["css-variable"](index.variables.values().next().value!, css),
  ).toMatchObject({ action: "release", managed: true, owners: [owner] });
  expect(
    resourceHandlers["json-property"](index.properties.values().next().value!, json),
  ).toMatchObject({ action: "release", managed: true, owners: [owner] });
  expect(resourceHandlers.package(index.packages.get("tokens")!, missing)).toMatchObject({
    action: "install",
    section: "dependencies",
    spec: "tokens@^2",
  });
});

it("requires both the recorded spelling and matching local evidence before deleting a member", () => {
  const { variables, properties } = transitions.release;
  expect(
    resourceHandlers["css-variable"](variables.values().next().value!, { ...css, important: true }),
  ).toMatchObject({ action: "keep_modified" });
  expect(
    resourceHandlers["json-property"](properties.values().next().value!, { ...json, value: 9 }),
  ).toMatchObject({ action: "keep_modified" });
});
