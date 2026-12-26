import { Effect } from "effect";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { computeHash } from "@/core/hash.js";
import { groupBySource, indexComponents } from "@/domain/componentIndex.js";
import { buildChangeSet, planComponent } from "@/domain/changeSet.js";
import type { ProjectState } from "@/domain/models/state.js";
import { hasFileChanges, selectUpdateRoots } from "@/domain/updatePlan.js";

const button = {
  path: "ui/button.tsx",
  hash: computeHash("export const Button = () => <button />;"),
};
const util = { path: "lib/utils.ts", hash: computeHash("export const cn = () => {};") };
const stored = { name: "legacy", installedAt: "2024-01-01T00:00:00Z", files: [button, util] };

describe("update plan core", () => {
  it("identifies conflicting keys without printing the registry URL", () => {
    const record = {
      ...stored,
      name: "button",
      source: "https://example.test/items?token=private",
    };
    const index = () =>
      indexComponents({ components: { first: record, second: record } }, process.cwd());
    expect(index).toThrow(/Duplicate component identity.*first.*second/);
    expect(index).not.toThrow(/private/);
  });

  it("indexes path aliases and updates the right storage key across registries", () => {
    const cwd = process.cwd();
    const previous: ProjectState = {
      components: {
        button: { ...stored, name: "button", source: "a.json" },
        "button#2": { ...stored, source: "./b.json", name: "button", version: "2" },
        legacy: stored,
      },
    };
    const bySource = indexComponents(previous, cwd);
    expect(bySource("b.json").get("button")?.key).toBe("button#2");
    expect(bySource(path.resolve("a.json")).get("button")?.key).toBe("button");
    expect(bySource("b.json").has("legacy")).toBe(false);
    const item = { name: "button", type: "registry:file", sourceMeta: {}, version: "3", files: [] };
    const change = planComponent(
      "b.json",
      item,
      bySource("b.json").get("button")?.record,
      [],
      [],
      "update",
      false,
    );
    const additional = planComponent("c.json", item, undefined, [], [], "add", false);
    const { next, changedOwners } = buildChangeSet(cwd, previous, [change, additional], "now");
    expect([...changedOwners.keys()]).toEqual(["button#2", "button#3"]);
    expect(changedOwners.get("button#2")).toBe(change);
    expect(changedOwners.get("button#3")).toBe(additional);
    expect(next.components.button).toBe(previous.components.button);
    expect(next.components["button#2"].version).toBe("3");
    expect(next.components["button#3"].source).toBe("c.json");
    expect(change.previous?.version).toBe("2");
  });

  it.each([
    ["./catalog", "catalog/registry.json"],
    ["./catalog", "catalog\\registry.json"],
    [".\\catalog\\registry.json", "catalog/registry.json"],
    [pathToFileURL(path.resolve("catalog/registry.json")).href, "catalog/registry.json"],
    ["shadcn://button.json", "https://ui.shadcn.com/r/button.json"],
    [
      "https://github.com/acme/ui/blob/main/r/button.json",
      "https://raw.githubusercontent.com/acme/ui/main/r/button.json",
    ],
  ])("matches a configured alias %s to the saved source %s", (alias, source) => {
    const groups = Effect.runSync(
      selectUpdateRoots(
        {
          components: { legacy: stored, "button#2": { ...stored, name: "button", source } },
        },
        { cwd: process.cwd(), registry: "ui", components: ["button"] },
        { ui: alias },
      ),
    );
    expect([...groups.values()]).toEqual([
      { source, entries: [["button#2", expect.objectContaining({ name: "button", source })]] },
    ]);
  });

  it("compares hashes independently of file order", () => {
    expect(hasFileChanges(stored, [util, button])).toBe(false);
    expect(hasFileChanges(stored, [util, { ...button, hash: computeHash("changed") }])).toBe(true);
  });

  it("detects removed and renamed files", () => {
    expect(hasFileChanges(stored, [button])).toBe(true);
    expect(hasFileChanges(stored, [button, { ...util, path: "lib/helpers.ts" }])).toBe(true);
  });

  it("requires a fresh install for empty or unhashed records", () => {
    expect(hasFileChanges({ ...stored, files: [] }, [button])).toBe(true);
    expect(hasFileChanges({ ...stored, files: [{ path: button.path }] }, [button])).toBe(true);
  });

  it("groups components by their original source, ignoring missing sources", () => {
    const lock = { ...stored, name: "button", source: "local.json" };
    const card = { ...lock, name: "card", source: "./local.json" };
    const { groups, unknownOwners } = groupBySource(
      [
        ["button", lock],
        ["card", card],
        ["legacy", stored],
      ],
      process.cwd(),
    );
    expect([...groups.values()]).toEqual([
      {
        source: "local.json",
        entries: [
          ["button", lock],
          ["card", card],
        ],
      },
    ]);
    expect(unknownOwners).toEqual(new Set(["legacy"]));
  });
});

it.each(["./local ui", pathToFileURL(path.resolve("local ui/registry.json")).href])(
  "rejects a second owner for the same local registry via %s",
  (source) => {
    const record = { ...stored, name: "button", source: "local ui/registry.json" };
    expect(() =>
      indexComponents({ components: { one: record, two: { ...record, source } } }, process.cwd()),
    ).toThrow(/Duplicate component identity.*one.*two/);
  },
);

it.each([
  ["catalog://host/r/a.json", "catalog://host/r/b.json"],
  ["https://example.test/r/a.json?v=1", "https://example.test/r/a.json?v=2"],
  [
    "https://github.com/acme/ui/blob/main/plain.json",
    "https://raw.githubusercontent.com/acme/ui/main/plain.json",
  ],
  ["./linked/registry.json", "./real/registry.json"],
])("keeps distinct manifest locations separate for %s", (source, other) => {
  const bySource = indexComponents(
    { components: { one: { ...stored, source }, two: { ...stored, source: other } } },
    process.cwd(),
  );
  expect(bySource(source).get(stored.name)?.key).toBe("one");
  expect(bySource(other).get(stored.name)?.key).toBe("two");
});
