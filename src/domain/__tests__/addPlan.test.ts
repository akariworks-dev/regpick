import { resolveRegistrySource } from "../registrySource.js";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../configModel.js";
import { buildInstallPlan, excludeSkippedWrites } from "../addPlan.js";
import { buildChangeSet, planComponent } from "../changeSet.js";
import { selectItemsFromFlags } from "../selection.js";
import type { RegistryItem } from "../models/index.js";

const items: RegistryItem[] = ["check", "calendar"].map((name) => ({
  name,
  type: "registry:icon",
  description: "icon",
  sourceMeta: {},
  files: [{ path: name + ".tsx" }],
}));

it("selects all or exact names and refuses the entire selection on a single typo", () => {
  expect(selectItemsFromFlags(items, { all: true })).toEqual(items);
  expect(selectItemsFromFlags(items, { components: ["check", "cal", "icon"] })).toMatchObject({
    message: "Unknown components: cal, icon",
  });
  expect(selectItemsFromFlags(items, { components: ["calendar", "calendar"] })).toEqual([items[1]]);
});

it("drops a skipped item and its writes together without modifying the input", () => {
  const plan = buildInstallPlan(items, "/app", { ...DEFAULT_CONFIG, plugins: [] });
  if (plan instanceof Error) throw plan;
  const [first, skipped] = plan.plannedWrites;
  const remaining = excludeSkippedWrites(plan, [skipped], { roots: items, installed: new Map() });
  expect(remaining).toEqual({ selectedItems: [items[0]], plannedWrites: [first] });
  expect(plan.selectedItems).toEqual(items);
});

it("keeps skipped managed files at their old base and never claims skipped local files", () => {
  const tracked = { path: "tracked.ts", hash: "original" };
  const old = { name: "check", source: "registry.json", files: [tracked], installedAt: "before" };
  const added = { path: "new.ts", hash: "new" };
  const change = planComponent(
    old.source,
    items[0],
    old,
    [
      {
        ...added,
        id: "/app/new.ts",
        content: "example",
        before: { hash: null, resolved: "/app/new.ts" },
      },
    ],
    [tracked.path, "local.ts"],
    "add",
    false,
  );
  const { next } = buildChangeSet("/app", { components: { check: old } }, [change], "after");
  expect(next.components.check).toMatchObject({
    skippedPaths: ["local.ts"],
    files: [added, tracked],
    installedAt: "after",
  });
  expect(old).toMatchObject({ files: [tracked], installedAt: "before" });
});

it("keeps inherited property names as literal sources", () => {
  expect(resolveRegistrySource("constructor", {})).toBe("constructor");
});
