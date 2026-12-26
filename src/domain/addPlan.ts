import { RegistryError, ValidationError } from "@/core/errors.js";
import type { InstalledComponents } from "./componentIndex.js";
import { resolveOutputPathFromPolicy } from "@/domain/pathPolicy.js";
import type {
  AddFlags,
  InstallPlan,
  OverwritePolicy,
  PlannedWrite,
  Registry,
  RegistryItem,
  ResolvedRegpickConfig,
} from "@/domain/models/index.js";
import { registryGraph } from "./registryGraph.js";

export function hasComponentName(item: RegistryItem) {
  return Boolean(item.name.trim()) && !item.sourceMeta.missingName;
}

export const resolveRegistryDependencies = (
  selectedItems: RegistryItem[],
  allItems: RegistryItem[],
  retained: ReadonlySet<string> = new Set(),
) => {
  const { ordered, missing, cycle } = registryGraph(selectedItems, allItems, retained);
  if (cycle)
    return new RegistryError({
      message: "Cyclic registry dependency detected: " + cycle.join(" -> "),
    });
  return {
    resolvedItems: ordered,
    missingDependencies: [...new Set(missing.map(({ dependency }) => dependency))],
  };
};

// Validation can report several independent findings. An installation must
// reject an incomplete graph before it can record it in the lockfile.
export const resolveInstallItems = (
  roots: RegistryItem[],
  { items, source }: Registry,
  retained?: ReadonlySet<string>,
) => {
  const graph = resolveRegistryDependencies(roots, items, retained);
  if (graph instanceof RegistryError) return graph;
  const { resolvedItems, missingDependencies } = graph;
  const invalid = resolvedItems.find((item) => !hasComponentName(item));
  if (invalid)
    return new RegistryError({
      message: `Missing component name or title at items[${items.indexOf(invalid)}] in ${source}.`,
    });
  if (missingDependencies.length) {
    const missing = missingDependencies.map((name) => (name.trim() ? name : JSON.stringify(name)));
    return new RegistryError({
      message: `Missing registry dependencies in ${source}: ${missing.join(", ")}`,
    });
  }
  return resolvedItems;
};

export const buildInstallPlan = (
  selectedItems: RegistryItem[],
  cwd: string,
  config: ResolvedRegpickConfig,
): InstallPlan | ValidationError => {
  const plannedWrites: PlannedWrite[] = [];
  for (const item of selectedItems) {
    if (item.sourceMeta.unsupported?.length)
      return new ValidationError({
        message:
          "Unsupported registry operations for " +
          item.name +
          ": " +
          item.sourceMeta.unsupported.join(", ") +
          ". Regpick cannot apply the complete item. No files written.",
      });
    for (const sourceFile of item.files) {
      const target = resolveOutputPathFromPolicy(item, sourceFile, cwd, config);
      if (target instanceof ValidationError) return target;
      plannedWrites.push({ item, sourceFile, ...target });
    }
  }
  return { selectedItems, plannedWrites };
};

export function resolveOverwritePolicy(
  flags: Pick<AddFlags, "overwrite">,
  configured: OverwritePolicy,
): OverwritePolicy {
  return flags.overwrite ? "overwrite" : configured;
}

type AddSelection = { roots: RegistryItem[]; installed: InstalledComponents };

export const excludeSkippedWrites = (
  plan: InstallPlan,
  skipped: PlannedWrite[],
  { roots, installed }: AddSelection,
) => {
  if (!skipped.length) return plan;
  const skippedPaths = new Set(skipped.map((write) => write.absoluteTarget));
  const writes = plan.plannedWrites.filter((write) => !skippedPaths.has(write.absoluteTarget));
  const remaining = new Set(writes.map((write) => write.item.name));
  // Components that only declare packages are still eligible.
  const available = plan.selectedItems.filter(
    (item) => !item.files.length || remaining.has(item.name),
  );
  if (available.length === plan.selectedItems.length)
    return { selectedItems: available, plannedWrites: writes };

  // Recompute the graph from the user's surviving choices. A skipped
  // component may already be installed, in which case its recorded
  // dependencies apply and its new upstream ones are irrelevant.
  const names = new Set(available.map((item) => item.name));
  const retained = new Set([...installed.keys()].filter((name) => !names.has(name)));
  const graph = resolveRegistryDependencies(
    roots.filter((item) => names.has(item.name)),
    available,
    retained,
  );
  if (graph instanceof RegistryError) return graph;
  const { resolvedItems, missingDependencies } = graph;
  if (missingDependencies.length)
    return new ValidationError({
      message: `Required registry components were skipped and are not installed: ${missingDependencies.join(", ")}. Review their files with --overwrite --diff before retrying.`,
    });
  const included = new Set(resolvedItems.map((item) => item.name));
  return {
    selectedItems: resolvedItems,
    plannedWrites: writes.filter((write) => included.has(write.item.name)),
  };
};
