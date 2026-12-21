import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ValidationError, type InstallError } from "@/core/errors.js";
import type { PreparedInstallation } from "@/workflows/changes.js";
import { commitChanges } from "@/transactions/commit.js";
import { installationInputs } from "@/project/approval.js";
import { readPackageManifest } from "@/workflows/dependencies.js";
import { saveBases } from "./bases.js";
import { checkInstallation } from "@/project/installation.js";

export const writeInstallation = Effect.fnUntraced(function* (
  command: "add" | "update",
  pending: PreparedInstallation,
  installDependencies?: Effect.Effect<void, InstallError>,
) {
  yield* checkInstallation(pending);
  const { plan, bases, executionPlan } = pending;
  const { cwd } = plan;
  const { saveBase, allowOutside } = executionPlan;
  const manifest = yield* readPackageManifest(cwd);
  if (!isDeepStrictEqual(pending.manifest.declarations, manifest.declarations))
    return yield* new ValidationError({
      message: "Project package declarations changed while planning. Retry the command.",
    });
  if (!isDeepStrictEqual(pending.configFiles, yield* installationInputs({ ...pending, manifest })))
    return yield* new ValidationError({
      message: "Project inputs changed while planning. Retry the command.",
    });
  if (saveBase || bases.some((change) => change.record.portableBases)) {
    yield* readExpectedLockfile(cwd, pending.lockHash);
    yield* saveBases(cwd, bases, saveBase);
  }
  yield* commitChanges({
    command,
    cwd,
    lockHash: pending.lockHash,
    next: plan.next,
    executionPlan,
    installDependencies,
    allowOutside,
  });
});
