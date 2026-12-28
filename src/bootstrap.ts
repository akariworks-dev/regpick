import { Effect } from "effect";
import type { AppError } from "@/core/errors.js";
import type { CommandIntent } from "@/domain/models/intent.js";
import { commandOutcome, type CliResult } from "@/interfaces/cli/outcome.js";
import {
  trackingForProject,
  removalForProject,
  readProject,
  conflictsForProject,
  type ReadIntent,
} from "@/application/read.js";
import type { ProjectServices } from "@/adapters/projectLayer.js";
import { presentCommand } from "@/interfaces/cli/output.js";
import { showExtraBases } from "@/interfaces/cli/checks.js";
import { showNoChanges } from "@/interfaces/cli/preview.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { registryLayer } from "@/application/registry.js";
import { changeSettings, settings } from "@/interfaces/cli/settings.js";
import { planCliAdd } from "@/interfaces/cli/add.js";
import { manageCache } from "@/interfaces/cli/cache.js";
import { reviewInstallation, reportInstallation } from "@/interfaces/cli/install.js";
import { checkedScope } from "@/planning/preview.js";
import { mergeLocations } from "@/planning/merge.js";
import { initWorkflow } from "@/interfaces/cli/init.js";
import { pack } from "@/interfaces/cli/pack.js";
import { confirmRemoval, showRemovalPlan } from "@/interfaces/cli/remove.js";
import { confirmTracking, showTrackingPlan } from "@/interfaces/cli/track.js";
import { planCliUpdate } from "@/interfaces/cli/update.js";
import { applyOperation, applyCommandInstallation, saveOriginals } from "@/application/apply.js";
import { runWriteCommand, type WriteIntent } from "@/application/command.js";

const readCommand = (intent: ReadIntent) =>
  Effect.flatMap(PromptPort, (prompt) =>
    readProject(intent, {
      chooseSource:
        prompt.interactive && !intent.flags.json
          ? () => prompt.text({ message: "Enter registry URL to list components from:" })
          : undefined,
      chooseItems:
        intent.command === "add" ? (items) => prompt.selectItems(items, intent) : undefined,
      reportBases: intent.flags.json ? undefined : showExtraBases(prompt),
    }),
  );

function writeCommand<R>(intent: WriteIntent, program: Effect.Effect<void, AppError, R>) {
  return Effect.flatMap(PromptPort, (report) => runWriteCommand(intent, report, program));
}

export function commandProgram(
  intent: CommandIntent,
): Effect.Effect<CliResult, AppError, ProjectServices | PromptPort> {
  switch (intent.command) {
    case "completion":
      return Effect.gen(function* () {
        const { completionScript } = yield* Effect.promise(
          () => import("./interfaces/cli/completion.js"),
        );
        process.stdout.write(completionScript(intent.shell));
        return { command: "completion" } as const;
      });
    case "review":
      return Effect.gen(function* () {
        const { reviewProjects } = yield* Effect.promise(
          () => import("@/interfaces/cli/reviewProjects.js"),
        );
        return yield* reviewProjects(intent);
      });
    case "conflicts": {
      return conflictsForProject(intent.flags, intent.request).pipe(
        Effect.map(
          ({ total, counts, conflicts, unverifiedPackages }) =>
            ({
              command: "conflicts",
              operation: intent.request.kind,
              status: "reviewed",
              total,
              counts,
              conflicts,
              unverifiedPackages,
            }) as const,
        ),
      );
    }
    case "cache":
      return manageCache(intent);
    case "status":
    case "doctor":
    case "list":
    case "validate":
      return readCommand(intent);
    case "create":
      return Effect.gen(function* () {
        const { createProject } = yield* Effect.promise(() => import("./interfaces/cli/create.js"));
        yield* createProject(intent);
      });
    case "config":
    case "registry":
      if (
        intent.operation === "show" ||
        intent.operation === "list" ||
        intent.operation === "get" ||
        intent.flags.dryRun
      )
        return Effect.asVoid(settings(intent));
      return writeCommand(intent, changeSettings(intent));
    case "init":
      return writeCommand(intent, initWorkflow(intent));
    case "pack":
      return writeCommand(intent, pack(intent));
    case "track": {
      if (intent.flags.dryRun) return readCommand(intent);
      return writeCommand(
        intent,
        Effect.gen(function* () {
          const pending = yield* trackingForProject(intent);
          yield* showTrackingPlan(pending.result);
          const confirmed = yield* confirmTracking(intent, pending);
          if (!confirmed) return;
          yield* applyOperation({ kind: "track", pending: confirmed.pending });
          yield* confirmed.success();
        }),
      );
    }
    case "remove": {
      if (intent.flags.dryRun) return readCommand(intent);
      return writeCommand(
        intent,
        Effect.gen(function* () {
          const pending = yield* removalForProject(intent);
          yield* showRemovalPlan(pending.inspection.result);
          const success = yield* confirmRemoval(intent, pending);
          yield* applyOperation({ kind: "remove", pending });
          yield* success();
        }),
      );
    }
    case "add":
    case "update": {
      if (intent.flags.dryRun) return readCommand(intent);
      const registry = registryLayer(intent.flags);
      const install = Effect.gen(function* () {
        const pending =
          intent.command === "add" ? yield* planCliAdd(intent) : yield* planCliUpdate(intent);
        if ("reason" in pending) {
          if (intent.flags.saveBase && pending.bases.length) {
            const count = yield* saveOriginals(pending);
            yield* (yield* PromptPort).info(`Saved merge bases: ${count}`);
          }
          return yield* showNoChanges(pending.reason, checkedScope(pending.bases));
        }
        const review = yield* reviewInstallation(intent.command, intent.flags, pending);
        const cached = yield* applyCommandInstallation(review);
        yield* reportInstallation(intent.command, intent.flags, review.pending, cached);
      });
      return writeCommand(intent, install.pipe(Effect.provide(registry)));
    }
  }
}

// Return the same result we showed. The demo can approve that exact preview
// without parsing terminal output or preparing a second plan.
const executeCommand = Effect.fnUntraced(function* (intent: CommandIntent) {
  const result = yield* commandProgram(intent);
  const outcome = commandOutcome(intent, result);
  if (!result || (result.command !== "completion" && result.command !== "review"))
    yield* presentCommand(intent, result, outcome);
  return { code: outcome.code, result };
});

export const runCommand = Effect.fnUntraced(function* (intent: CommandIntent) {
  const command = executeCommand(intent);
  if (intent.command === "update" && intent.flags.merge && !intent.flags.json) {
    const { diff, dryRun, yes, all, expectPlan } = intent.flags;
    if (diff || (!dryRun && !yes && !all && !expectPlan && (yield* PromptPort).interactive))
      return yield* command.pipe(Effect.provideService(mergeLocations, new Map()));
  }
  return yield* command;
});
