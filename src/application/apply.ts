import { Effect } from "effect";
import { isPlannedPackages } from "@/domain/models/plan.js";
import { isSha256 } from "@/core/digest.js";
import { ValidationError } from "@/core/errors.js";
import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { installPackages } from "@/execution/exec/service.js";
import type { Removal } from "@/project/remove.js";
import type { ReadyTracking } from "@/project/track.js";
import { assertNoPendingOperation, verifyWriteSession } from "@/transactions/session.js";
import type { PreparedInstallation, noChanges } from "@/workflows/changes.js";
import { saveBases } from "@/writer/bases.js";
import { writeInstallation } from "@/writer/installation.js";
import { writeRemoval } from "@/writer/remove.js";
import { writeTracking } from "@/writer/track.js";

type ApprovedInstallation = {
  kind: "add" | "update";
  pending: PreparedInstallation;
  packages: "allow" | "skip" | "deny";
};

type ApprovedOperation =
  | { kind: "track"; pending: ReadyTracking }
  | { kind: "remove"; pending: Removal }
  | ApprovedInstallation;

const checkWriteSession = Effect.fnUntraced(function* (plannedCwd: string) {
  yield* verifyWriteSession(plannedCwd);
  // Review can run project code. Recheck before saving originals or writing files.
  yield* assertNoPendingOperation(plannedCwd);
  return plannedCwd;
});

// Only internal plans rebuilt under the lock reach the writers. A declined
// optional CLI install differs from refusing a required package command.
export const applyOperation = Effect.fnUntraced(function* (operation: ApprovedOperation) {
  const plannedCwd =
    operation.kind === "track" || operation.kind === "remove"
      ? operation.pending.cwd
      : operation.pending.plan.cwd;
  const cwd = yield* checkWriteSession(plannedCwd);
  if (operation.kind === "track" || operation.kind === "remove") {
    if (operation.kind === "track") yield* writeTracking(operation.pending);
    else yield* writeRemoval(operation.pending);
    return "none" as const;
  }
  const { pending } = operation;
  if (
    (pending.stage !== "prepared" && pending.stage !== "reviewed") ||
    pending.candidate ||
    pending.executionPlan?.kind !== "installation" ||
    !isPlannedPackages(pending.executionPlan.packages) ||
    typeof pending.executionPlan.saveBase !== "boolean" ||
    typeof pending.executionPlan.allowOutside !== "boolean" ||
    (pending.stage === "reviewed"
      ? typeof pending.planId !== "string" || !isSha256(pending.planId)
      : operation.kind !== "add" || pending.planId !== undefined)
  )
    return yield* new ValidationError({ message: "Invalid installation plan." });
  const { packages } = pending.executionPlan;
  if (
    packages.kind === "install" &&
    operation.packages !== "allow" &&
    operation.packages !== "skip"
  )
    return yield* new ValidationError({
      message: "Package installation was not approved. Nothing was applied.",
    });
  const install =
    operation.packages === "allow" && packages.kind === "install"
      ? installPackages(cwd, packages.commands)
      : undefined;
  yield* writeInstallation(operation.kind, pending, install);
  if (install) return "installed" as const;
  return packages.kind === "none" ? ("none" as const) : ("deferred" as const);
});

export const saveOriginals = Effect.fnUntraced(function* (pending: ReturnType<typeof noChanges>) {
  if (pending.candidate)
    return yield* new ValidationError({ message: "Candidates are read-only." });
  const cwd = yield* checkWriteSession(pending.cwd);
  yield* readExpectedLockfile(cwd, pending.lockHash);
  return yield* saveBases(cwd, pending.bases);
});

// Optional caching happens only after a successful installation. Required
// portable and explicit originals are saved by the writer before commit.
export const applyCommandInstallation = Effect.fnUntraced(function* (
  review: ApprovedInstallation & { autoBase?: boolean },
) {
  yield* applyOperation(review);
  const { pending, autoBase } = review;
  if (!autoBase || !pending.plan.mutations.size) return 0;
  return yield* cachePrivateOriginals(pending).pipe(
    Effect.catch(() => Effect.succeed("failed" as const)),
  );
});

const cachePrivateOriginals = Effect.fnUntraced(function* (pending: PreparedInstallation) {
  const cwd = yield* checkWriteSession(pending.plan.cwd);
  return yield* saveBases(
    cwd,
    pending.plan.changes
      .filter((change) => !change.record.portableBases)
      .map((change) => ({
        ...change,
        files: change.files.filter((file) => pending.plan.mutations.has(file.id)),
      })),
  );
});
