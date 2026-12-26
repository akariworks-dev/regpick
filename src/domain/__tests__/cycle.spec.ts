import { fullProposal } from "../models/state.js";
import { expect, test } from "vitest";
import { resolveRegistryDependencies } from "../addPlan.js";
import { installedGraph, registryGraph } from "../registryGraph.js";

test("reports the exact cycle and does not mistake a diamond for a cycle", () => {
  const component = (name: string, ...registryDependencies: string[]) => ({
    name,
    registryDependencies,
    files: [],
    type: "registry:component",
    sourceMeta: {},
  });
  const a = component("A", "B", "C");
  const b = component("B", "D");
  const c = component("C", "D");
  const d = component("D");
  expect(resolveRegistryDependencies([a], [a, b, c, d])).toEqual({
    resolvedItems: [d, b, c, a],
    missingDependencies: [],
  });
  expect(resolveRegistryDependencies([a], [a, b, c])).toEqual({
    resolvedItems: [b, c, a],
    missingDependencies: ["D"],
  });
  expect(resolveRegistryDependencies([a], [a, b, c, component("D", "A")])).toMatchObject({
    _tag: "RegistryError",
    message: "Cyclic registry dependency detected: A -> B -> D -> A",
  });
});

test("resolves long chains without overflowing the call stack", () => {
  const items = Array.from({ length: 15000 }, (_, index) => ({
    name: String(index),
    registryDependencies: index ? [String(index - 1)] : [],
  }));
  const result = registryGraph([items.at(-1)!], items);
  expect(result.ordered).toHaveLength(items.length);
  expect(result.ordered[0]).toBe(items[0]);
  expect(result.ordered.at(-1)).toBe(items.at(-1));
  expect(result.cycle).toBeUndefined();
  expect(result.missing).toEqual([]);
});

test("resolves normalized sources independently even when names and lockfile keys differ", () => {
  const item = { files: [], installedAt: "" };
  const graph = installedGraph(
    process.cwd(),
    fullProposal({
      components: {
        button: { ...item, name: "button", source: "./ui.json", registryDependencies: ["label"] },
        label: { ...item, name: "label", source: "other.json", registryDependencies: ["button"] },
        "label#2": { ...item, source: "ui.json", name: "label" },
      },
    }),
  );
  expect(graph.cycles).toEqual([]);
  expect(graph.missing).toEqual([
    { component: { name: "label", source: "other.json" }, dependency: "button" },
  ]);
  expect(graph.required.map(({ name }) => name)).toEqual(["label", "button", "label"]);
});

test("isolates unknown dependency lists by registry and by reachability", () => {
  const stored = { name: "unrelated", files: [], installedAt: "before", source: "./ui.json" };
  const previous = {
    components: {
      label: { ...stored, name: "label", source: "other.json", registryDependencies: [] },
      "label#2": { ...stored, name: "label" },
      unrelated: stored,
      "legacy#2": { files: [], installedAt: "before", name: "label" },
    },
  };
  const proposed = {
    components: {
      ...previous.components,
      button: { ...stored, name: "button", source: "ui.json", registryDependencies: ["label"] },
    },
  };
  const graph = installedGraph(process.cwd(), {
    previous,
    next: structuredClone(proposed),
    changedOwners: new Map([["button", proposed.components.button]]),
  });
  expect(graph.unverified).toEqual([{ name: "label", source: "./ui.json" }]);
  expect(graph.unresolved).toEqual(["label"]);
  expect(graph.missing).toEqual([]);
});

test("follows retained dependencies across manifest aliases without crossing registry boundaries", () => {
  const common = { files: [], installedAt: "before" };
  const toolbar = { ...common, name: "toolbar", source: "./ui", registryDependencies: ["button"] };
  const button = {
    ...common,
    name: "button",
    source: "ui/registry.json",
    registryDependencies: ["toolbar"],
  };
  const state = {
    components: {
      button: { ...common, name: "button", source: "other.json", registryDependencies: [] },
      toolbar,
      "button#2": button,
    },
  };
  const graph = installedGraph(process.cwd(), {
    previous: state,
    next: state,
    changedOwners: new Map([["toolbar", toolbar]]),
  });
  expect(graph.missing).toEqual([]);
  expect(graph.required).toEqual([button, toolbar]);
  expect(graph.cycles).toEqual([{ source: "./ui", cycle: ["toolbar", "button", "toolbar"] }]);
});
