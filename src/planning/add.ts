import { Effect } from "effect";
import { ConfigTag } from "@/configuration/port.js";
import {
  buildInstallPlan,
  excludeSkippedWrites,
  resolveOverwritePolicy,
} from "@/domain/addPlan.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import type { AddIntent, PlannedWrite } from "@/domain/models/index.js";
import { inspectInstallTargets, noChanges, prepareChanges } from "./changes.js";
import { previewInstallation } from "./preview.js";
import { openReview } from "./installation.js";
import { loadSelection, type ChooseItems } from "./selection.js";
import { collectDecisions, type ReviewChoices } from "./reviewChoices.js";

export const loadAdd = (intent: AddIntent, choose?: ChooseItems) =>
  Effect.gen(function* () {
    const { flags } = intent;
    const config = yield* ConfigTag;
    const selection = yield* loadSelection(intent, choose);
    const { installed, source, previous, roots } = selection;
    const plan = buildInstallPlan(selection.items, flags.cwd, config);
    if (plan instanceof Error) return yield* plan;
    const { snapshots } = yield* inspectInstallTargets(
      flags.cwd,
      plan.plannedWrites.map((write) => write.absoluteTarget),
    );
    // An explicit skip policy can prune files and orphaned dependencies
    // before content loading. Interactive answers use the review below.
    const policy = resolveOverwritePolicy(flags, config.install.overwritePolicy);
    const excluded: PlannedWrite[] = [];
    if (policy !== "overwrite") {
      const inputs = yield* ProjectInputs;
      for (const write of plan.plannedWrites) {
        const { hash, resolved } = snapshots.get(write.absoluteTarget)!;
        // A missing file normally needs no prompt. For an excluded path
        // only an explicit overwrite can authorize creating it again.
        if (hash === null) {
          const stored = installed.get(write.item.name)?.record;
          if (!stored?.skippedPaths?.includes(write.relativeTarget)) continue;
        } else if (policy !== "skip") continue;
        inputs.skippedTarget(write.absoluteTarget, { hash, resolved });
        excluded.push(write);
      }
    }
    const approved = excludeSkippedWrites(plan, excluded, selection);
    if (approved instanceof Error) return yield* approved;
    const skipped = excluded.map((file) => file.relativeTarget);
    if (!approved.selectedItems.length)
      return yield* noChanges("no_selection", { cwd: flags.cwd, lockHash: previous.hash, skipped });
    const candidates = yield* prepareChanges(
      "add",
      { ...flags, overwrite: policy === "overwrite" },
      installed,
      source,
      approved,
      excluded,
      snapshots,
    );
    const requested = new Set(roots.map((item) => item.name));
    return {
      kind: "add" as const,
      registry: intent.source,
      previous: previous.value,
      lockHash: previous.hash,
      candidates,
      skipped,
      selectedRoots: candidates.filter((change) => requested.has(change.item.name)),
    };
  });

// A preview and a terminal add defer package commands until approval.
export const planAdd = <R = never>(
  intent: AddIntent,
  choose?: ChooseItems,
  choices?: ReviewChoices<R>,
) =>
  Effect.gen(function* () {
    const session = yield* loadAdd(intent, choose);
    if ("reason" in session) return session;
    const review = openReview(intent.flags, session);
    if (choices) yield* collectDecisions(review, choices);
    return yield* review.draft();
  });

export const previewAdd = (intent: AddIntent, choose?: ChooseItems) =>
  planAdd(intent, choose).pipe(
    Effect.flatMap((pending) => previewInstallation("add", intent.flags, pending)),
  );
