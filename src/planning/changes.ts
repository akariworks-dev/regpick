import type { Decision } from "@/engine/review.js";
import type { StateProposal } from "@/domain/models/state.js";
import {
  installationTargets,
  type InstallationPlan,
  type TargetOperation,
} from "@/engine/operationPlan.js";
import { Effect } from "effect";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { ConfigTag } from "@/configuration/port.js";
import { ValidationError } from "@/core/errors.js";
import { isPackageSpec } from "@/domain/dependencies.js";
import { planFileResources, planPackageResources } from "@/engine/resourcePlan.js";
import { unresolvedOwnership, type InstalledComponents } from "@/domain/componentIndex.js";
import { installedGraph } from "@/domain/registryGraph.js";
import type { DependencyIssue, ValidationDetails } from "@/domain/models/resultFields.js";
import type { ExternalDependency, PreviewResult } from "@/domain/models/preview.js";
import {
  buildChangeSet,
  planComponent,
  type ComponentChange,
  type Snapshot,
} from "@/domain/changeSet.js";
import type {
  AddFlags,
  DependencyPlan,
  InstallPlan,
  PlannedWrite,
  ProjectState,
} from "@/domain/models/index.js";
import { readPortableBase } from "@/adapters/portableBases.js";
import type { DocumentAnswers } from "./documents.js";
import { checkedResources, reconcileResources } from "./resources.js";
import { verifyImports } from "./verifyImports.js";
import { checkRetainedBases } from "./bases.js";
import { prepareFiles } from "./files.js";
import { describeDependency, readPackageDeclarations } from "./dependencies.js";
import { inspectTargets } from "@/adapters/fs/targets.js";

// Validate the entire batch before opening the journal or creating directories.
export const inspectInstallTargets = (cwd: string, targets: string[]) =>
  inspectTargets(
    cwd,
    targets,
    Effect.map(ConfigTag, (config) => config.install.allowOutsideProject),
  );

export const prepareChanges = (
  command: "add" | "update" | "track",
  flags: AddFlags,
  installed: InstalledComponents,
  source: string,
  plan: InstallPlan,
  skipped: PlannedWrite[] = [],
  before?: ReadonlyMap<string, Snapshot>,
) =>
  Effect.gen(function* () {
    const excluded = new Set(
      command !== "update"
        ? skipped
        : plan.plannedWrites.filter(({ item, relativeTarget }) =>
            installed.get(item.name)?.record.skippedPaths?.includes(relativeTarget),
          ),
    );
    const skippedByItem = new Map<string, string[]>();
    for (const write of excluded) {
      const paths = skippedByItem.get(write.item.name) ?? [];
      paths.push(write.relativeTarget);
      skippedByItem.set(write.item.name, paths);
    }
    const plannedWrites = plan.plannedWrites.filter((write) => !excluded.has(write));
    const snapshots =
      before ??
      (yield* inspectInstallTargets(
        flags.cwd,
        plannedWrites.map((write) => write.absoluteTarget),
      )).snapshots;
    const byItem = yield* prepareFiles({ ...plan, plannedWrites }, snapshots, installed);
    const sources = new Map(
      (yield* ConfigTag).plugins
        .filter((plugin) => plugin.type === "source")
        .map((plugin) => ["source:" + plugin.name, plugin]),
    );
    const changes: ComponentChange[] = [];
    for (const item of plan.selectedItems) {
      const change = planComponent(
        source,
        item,
        installed.get(item.name)?.record,
        byItem.get(item.name) ?? [],
        skippedByItem.get(item.name) ?? [],
        command === "track" ? "add" : command,
        Boolean(flags.overwrite),
      );
      const adapter = sources.get(item.sourceMeta.type ?? "");
      if (adapter && item.sourceMeta.originalSource?.startsWith(adapter.scheme + "://"))
        change.sourcePlugin = {
          type: adapter.type,
          apiVersion: adapter.apiVersion,
          name: adapter.name,
          version: adapter.version,
        };
      // Tracking never converts or writes bases for an existing component.
      if (command === "track" && change.previous) {
        changes.push(change);
        continue;
      }
      if (flags.portable && !change.record.portableBases) {
        change.record = { ...change.record, portableBases: true };
        change.changed = true;
      }
      if (change.record.portableBases) {
        for (const file of change.files) {
          if (
            /(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|[^/\\]*\.(?:pem|key|p12))$/i.test(
              file.path,
            ) ||
            /-----BEGIN (?:\w+ )?PRIVATE KEY-----/.test(file.content)
          )
            return yield* new ValidationError({
              message: "Refusing to store a sensitive portable base for " + file.path + ".",
            });
          // Check for directory redirects or corrupt immutable entries during
          // previews, before the first write in an unattended installation.
          const current = yield* readPortableBase(flags.cwd, file.hash);
          if (flags.portable && current === undefined) change.changed = true;
        }
      }
      changes.push(change);
    }
    return changes;
  });

export type CandidateReview = {
  candidateId: string;
  externalDependencies: readonly ExternalDependency[];
};

type InstallationData = {
  readonly cwd: string;
  readonly lockHash: string | null;
  readonly next: ProjectState;
  readonly targets: readonly TargetOperation[];
  readonly changes: readonly ComponentChange[];
  readonly bases: readonly ComponentChange[];
  readonly declarations: ReadonlyMap<string, string>;
  readonly packages: DependencyPlan;
  readonly warnings: DependencyIssue[];
  readonly skipped: string[];
};

export type ApprovalScope = { kind: "update" } | { kind: "add"; registry: string };

// A preview cannot issue package commands. CLI adds defer them until document
// consent. All writes, including those adds, must finalize the same plan.
export type UnpreparedInstallation = InstallationData & {
  readonly stage: "unprepared";
  readonly decisions: readonly Decision[];
  readonly scope: ApprovalScope;
  readonly candidate?: never;
  readonly planId?: never;
};

export type PreparedInstallation = InstallationData &
  InstallationPlan & {
    readonly stage: "reviewed";
    readonly candidate?: never;
    readonly planId: string;
  };

export type Installation =
  | UnpreparedInstallation
  | PreparedInstallation
  | (InstallationData & {
      readonly stage: "candidate";
      readonly candidate: CandidateReview;
      readonly planId?: never;
    });

export const noChanges = Effect.fnUntraced(function* (
  reason: NonNullable<PreviewResult["reason"]>,
  {
    cwd,
    lockHash,
    skipped = [],
    bases = [],
    candidate,
  }: {
    cwd: string;
    lockHash: string | null;
    skipped?: string[];
    bases?: ComponentChange[];
    candidate?: CandidateReview;
  },
) {
  return {
    reason,
    cwd,
    lockHash,
    skipped,
    bases,
    candidate,
    inputs: yield* (yield* ProjectInputs).snapshot,
  };
});
export type NoChanges = Effect.Success<ReturnType<typeof noChanges>>;

function installationGraph(cwd: string, proposal: StateProposal) {
  // Reconciled document evidence may change on a retained owner. It does not
  // make that owner a new root of the requested package operation.
  const graph = installedGraph(cwd, proposal);
  const [cyclic] = graph.cycles;
  if (cyclic)
    return new ValidationError({
      message: `Cyclic registry dependency in the planned installation from ${cyclic.source}: ${cyclic.cycle.join(" -> ")}. Review excluded or skipped components and update them together.`,
    });
  const [missing] = graph.missing;
  if (missing)
    return new ValidationError({
      message: `Missing registry dependency in the planned installation from ${missing.component.source}: ${missing.component.name} requires ${JSON.stringify(missing.dependency)}.`,
    });
  const unresolved = unresolvedOwnership(graph.unresolved);
  if (unresolved) return unresolved;
  const unverifiedComponents = graph.unverified;
  if (unverifiedComponents.length)
    return new ValidationError({
      message: `Cannot verify registry dependencies for ${unverifiedComponents.map(({ name }) => JSON.stringify(name)).join(", ")}. Review regpick update --diff for these components, update them and retry the original plan.`,
      details: { unverifiedComponents } satisfies ValidationDetails,
    });
  for (const record of graph.required)
    for (const spec of [...(record.dependencies ?? []), ...(record.devDependencies ?? [])])
      if (!isPackageSpec(spec))
        return new ValidationError({
          message: `Invalid dependency specification in registry for ${record.name}: ${JSON.stringify(spec)}`,
        });
  return graph;
}

// Conflict reports, guided decisions and final plans all start from the
// same ownership index. Only the final pass may produce document writes.
export const proposeInstallation = (
  cwd: string,
  previous: ProjectState,
  scope: readonly ComponentChange[],
) =>
  Effect.gen(function* () {
    const changes = scope.filter((change) => change.changed);
    const proposal = buildChangeSet(cwd, previous, changes, new Date().toISOString());
    // Each source already has a verified location. Inspect only other paths
    // (including retained owners), and recheck all of them before writing.
    const known = new Map<string, string>();
    for (const { files } of scope)
      for (const file of files) known.set(file.path, file.before.resolved);
    const resources = yield* checkedResources(cwd, proposal, (yield* ConfigTag).install, {
      inspectPath: (yield* ProjectInputs).reader.inspectPath,
      known,
    });
    return { changes, proposal, resources };
  });

export const installationPackages = (
  cwd: string,
  { proposal, resources, changes }: Effect.Success<ReturnType<typeof proposeInstallation>>,
) =>
  Effect.gen(function* () {
    const graph = installationGraph(cwd, proposal);
    if (graph instanceof ValidationError) return yield* graph;
    const declarations = yield* readPackageDeclarations(cwd);
    const result = planPackageResources(resources.packages, declarations, {
      check: graph.required,
      install: changes.map((change) => change.packages),
    });
    return { declarations, ...result };
  });

export const planInstallation = (
  cwd: string,
  previous: ProjectState,
  lockHash: string | null,
  scope: ComponentChange[],
  skipped: string[] = [],
  answers?: DocumentAnswers,
) =>
  Effect.gen(function* () {
    const selection = yield* proposeInstallation(cwd, previous, scope);
    const { changes, proposal, resources } = selection;
    if (skipped.length) yield* checkRetainedBases(cwd, scope);
    const { next, documents } = yield* reconcileResources(cwd, proposal, resources, answers);
    const mutations = planFileResources(resources.files, proposal.candidates);
    if (mutations instanceof ValidationError) return yield* mutations;
    yield* verifyImports(cwd, mutations);
    const { declarations, packages, conflicts, unverified } = yield* installationPackages(
      cwd,
      selection,
    );
    if (conflicts.length)
      return yield* new ValidationError({
        message: `Dependency conflict detected.\n${conflicts.map(describeDependency).join("\n")}\nInstallation stopped before writing files.`,
        details: { conflicts } satisfies ValidationDetails,
      });
    return {
      cwd,
      changes,
      next,
      lockHash,
      targets: installationTargets(scope, mutations, documents),
      bases: scope,
      declarations,
      packages,
      warnings: unverified,
      skipped,
    } satisfies InstallationData;
  });
