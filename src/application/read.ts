import { Effect } from "effect";
import type {
  CommandIntent,
  TrackIntent,
  RemoveIntent,
  RegistryFlags,
  UpdateIntent,
} from "@/domain/models/intent.js";
import { InputLayer, ProjectInputs } from "@/adapters/fs/snapshot.js";
import { installationHistory } from "@/adapters/history.js";
import { readConfig } from "@/configuration/loader.js";
import { registryLayer } from "./registry.js";
import { inspectProject } from "./inspect.js";
import { validateRegistry } from "./validate.js";
import { validateRegistryFormat } from "./validateFormat.js";
import { planRemoval } from "@/planning/remove.js";
import { planTracking } from "@/planning/track.js";

import { toAppError, type AppError, type UserCancelled } from "@/core/errors.js";
import { commandResult, failureResult } from "./result.js";
import type { ProjectServices } from "@/adapters/projectLayer.js";
import type { CommandResult } from "@/domain/models/results.js";
import { previewAdd } from "@/planning/add.js";
import { previewUpdate } from "@/planning/update.js";
import { collectConflicts } from "./conflicts.js";
import { installationInput } from "./replay.js";
import { decode, install } from "./contract.js";
import { listRegistry } from "./list.js";
import type { ChooseItems } from "@/planning/selection.js";

// Keep service setup specific to each operation. In particular removing a
// component by name needs neither a registry nor executable configuration.
export const removalForProject = (intent: RemoveIntent) =>
  Effect.gen(function* () {
    const sources = intent.flags.registry
      ? (yield* readConfig(intent.flags.cwd, yield* ProjectInputs)).config.registry.sources
      : {};
    return yield* planRemoval(intent, sources);
  }).pipe(Effect.provide(InputLayer));

export const trackingForProject = Effect.fnUntraced(function* (intent: TrackIntent) {
  const history = yield* installationHistory(intent.flags.cwd, intent.flags.from);
  return yield* planTracking(intent, history).pipe(
    Effect.provide(registryLayer(intent.flags, history)),
  );
});

function inspectForProject(intent: Extract<CommandIntent, { command: "status" | "doctor" }>) {
  const { cwd } = intent.flags;
  const access = readConfig(cwd).pipe(
    Effect.map(({ config }) => config.install.allowOutsideProject),
  );
  return inspectProject(cwd, intent.command, access, intent.flags.bases);
}

export const conflictsForProject = (flags: RegistryFlags, input: unknown) => {
  const request = decode(install, input);
  const options = installationInput({ cwd: flags.cwd, offline: !!flags.offline }, request);
  return collectConflicts(request, options).pipe(Effect.provide(registryLayer(flags)));
};

export const updateForProject = (flags: UpdateIntent["flags"]) =>
  previewUpdate(flags).pipe(Effect.provide(registryLayer(flags)));

export type ReadIntent = Extract<
  CommandIntent,
  { command: "list" | "validate" | "status" | "doctor" | "remove" | "track" | "add" | "update" }
>;

type ReadOptions = {
  chooseSource?: () => Effect.Effect<string, UserCancelled>;
  chooseItems?: ChooseItems;
  reportBases?: (extra: { total: number; inHead?: number } | undefined) => Effect.Effect<void>;
};

// Installation intents here always return previews, without a write session.
export function readProject(
  intent: ReadIntent,
  { chooseSource, chooseItems, reportBases }: ReadOptions = {},
): Effect.Effect<CommandResult, AppError, ProjectServices> {
  switch (intent.command) {
    case "status":
    case "doctor":
      return inspectForProject(intent).pipe(
        Effect.tap(({ inventory }) =>
          reportBases ? Effect.flatMap(inventory, reportBases) : Effect.void,
        ),
        Effect.map(({ result }) => result),
      );
    case "validate":
      return intent.flags.format === "shadcn"
        ? validateRegistryFormat(intent)
        : validateRegistry(intent).pipe(Effect.provide(registryLayer(intent.flags)));
    case "list":
      return listRegistry(intent, chooseSource).pipe(Effect.provide(registryLayer(intent.flags)));
    case "remove":
      return removalForProject(intent).pipe(Effect.map(({ inspection }) => inspection.result));
    case "track":
      return trackingForProject(intent).pipe(Effect.map(({ result }) => result));
    case "add":
      return previewAdd(intent, chooseItems).pipe(Effect.provide(registryLayer(intent.flags)));
    case "update":
      return updateForProject(intent.flags);
  }
}

// A roster is one read-only operation. Keep both checks on its fiber and
// preserve the versioned evidence format used by independent CI artifacts.
export const reviewCheckout = Effect.fnUntraced(function* (
  cwd: string,
  registry: string,
  candidate: string,
  offline: boolean,
) {
  const evidence = (intent: ReadIntent) =>
    readProject(intent).pipe(
      Effect.match({ onSuccess: commandResult, onFailure: failureResult }),
      Effect.catchDefect((error) => Effect.succeed(failureResult(toAppError(error)))),
    );
  const preview = yield* evidence({
    command: "update",
    flags: {
      ...installationInput({ cwd, offline }, { registry, merge: true }),
      candidate,
      explain: true,
      typecheck: true,
    },
  });
  const doctor = yield* evidence({ command: "doctor", flags: { cwd, json: true, bases: true } });
  return { preview, doctor };
});
