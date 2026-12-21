import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ValidationError, type InstallError } from "@/core/errors.js";
import type { PreparedInstallation } from "@/workflows/changes.js";
import { commitChanges } from "@/transactions/commit.js";
import { readDeclaredPackages } from "@/workflows/dependencies.js";
import { saveBases } from "./bases.js";
import { checkInstallation } from "@/project/installation.js";

export const writeInstallation = Effect.fnUntraced(function* (
  command: "add" | "update",
  pending: PreparedInstallation,
  installDependencies?: Effect.Effect<void, InstallError>,
) {
  yield* checkInstallation(pending);
  const { plan, bases, declarations, executionPlan } = pending;
  const { cwd } = plan;
  const { saveBase, allowOutside } = executionPlan;
  if (!isDeepStrictEqual(declarations, yield* readDeclaredPackages(cwd)))
    return yield* new ValidationError({
      message: "Project package declarations changed while planning. Retry the command.",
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
