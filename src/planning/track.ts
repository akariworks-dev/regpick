import path from "node:path";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import { buildInstallPlan } from "@/domain/addPlan.js";
import type { ComponentChange } from "@/domain/changeSet.js";
import type { TrackIntent } from "@/domain/models/intent.js";
import type { TrackingFile, TrackingResult } from "@/domain/models/results.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { ProjectReader } from "@/adapters/fs/port.js";
import type { InstallationHistory } from "@/adapters/history.js";
import { trackingTargets } from "@/engine/operationPlan.js";
import { classifyTracking } from "@/engine/tracking.js";
import { ConfigTag } from "@/configuration/port.js";
import { configIdentity } from "@/configuration/identity.js";
import { loadSelection } from "./selection.js";
import { planInstallation, prepareChanges } from "./changes.js";
import { documentView } from "./documents.js";
import { fileDiff } from "./diff.js";
import { makeBaseReader, inspectBases } from "./bases.js";
import { inspectTargets } from "@/adapters/fs/targets.js";

export const planTracking = (intent: TrackIntent, history?: InstallationHistory) =>
  Effect.gen(function* () {
    const { flags } = intent;
    const { cwd } = flags;
    const config = yield* ConfigTag;
    const { items, source, installed, previous } = yield* loadSelection(intent);
    const plan = buildInstallPlan(items, cwd, config);
    if (plan instanceof Error) return yield* plan;
    const { snapshots, root } = yield* inspectTargets(
      cwd,
      plan.plannedWrites.map((write) => write.absoluteTarget),
      Effect.succeed(false),
    );
    if (history)
      yield* Effect.forEach(
        plan.plannedWrites.filter(({ item }) => !installed.has(item.name)),
        ({ relativeTarget, absoluteTarget }) =>
          Effect.map(history.hash(relativeTarget), (hash) => {
            snapshots.get(absoluteTarget)!.installationHash = hash;
          }),
        { concurrency: 8, discard: true },
      );
    const candidates = yield* prepareChanges(
      "track",
      flags,
      installed,
      source,
      plan,
      [],
      snapshots,
    );
    // Registry plugins may have changed a project alias during preparation.
    if ((yield* (yield* ProjectReader).inspectPath(cwd)).resolved !== root)
      return yield* new ValidationError({ message: "Project directory changed while planning." });
    const changes: ComponentChange[] = [];
    const readBase = yield* makeBaseReader(cwd);
    const components: TrackingResult["components"] = [];
    for (const change of candidates) {
      const { item, previous: existing } = change;
      const files: TrackingFile[] = [];
      const review = classifyTracking(change, history?.commit);
      for (const [index, file] of change.files.entries()) {
        if (file.before.resolved !== path.resolve(root, file.path))
          return yield* new ValidationError({
            message: "Cannot track a symlinked target at " + file.path + ".",
          });
        const facts = review.files[index];
        files.push(
          flags.diff && facts.local !== "unchanged"
            ? { ...facts, diff: yield* fileDiff(file) }
            : facts,
        );
      }
      const { action, blockReason } = review;
      components.push({
        source,
        name: item.name,
        files,
        action,
        ...(blockReason && { blockReason }),
        ...(existing && { existingBases: yield* inspectBases(readBase, existing, flags.bases) }),
        dependencies: item.dependencies ?? [],
        devDependencies: item.devDependencies ?? [],
        registryDependencies: item.registryDependencies ?? [],
      });
      if (review.action === "track") changes.push(review.verified);
    }
    const view = {
      command: "track",
      commit: history?.commit ?? null,
      components,
      bases: flags.portable ? "portable" : "private",
    } as const;
    // Incomplete verification is terminal. A partial selection never gets
    // execution targets, originals to cache or a proposed lockfile.
    if (components.some((component) => component.action === "blocked"))
      return { result: { ...view, status: "unverified" } satisfies TrackingResult };
    if (!changes.length)
      return { result: { ...view, status: "already_tracked" } satisfies TrackingResult };
    const installation = yield* planInstallation(cwd, previous.value, previous.hash, changes);
    const targets = trackingTargets(candidates, installation.targets);
    if (targets instanceof ValidationError) return yield* targets;
    return {
      cwd,
      result: { ...view, status: "ready", ...documentView(targets) } satisfies TrackingResult,
      lockHash: previous.hash,
      next: installation.next,
      changes,
      candidates,
      command: "track" as const,
      targets,
      inputs: yield* (yield* ProjectInputs).snapshot,
      config: configIdentity(config),
    };
  });

export type TrackingPlan = Effect.Success<ReturnType<typeof planTracking>>;
export type ReadyTracking = Extract<TrackingPlan, { result: { status: "ready" } }>;
