import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { installPackages } from "@/execution/exec/service.js";
import type { Removal } from "@/project/remove.js";
import type { TrackingPlan } from "@/project/track.js";
import { assertNoPendingOperation, WriteSession } from "@/transactions/session.js";
import type { Installation, PreparedInstallation, noChanges } from "@/workflows/changes.js";
import { saveBases } from "@/writer/bases.js";
import { writeInstallation } from "@/writer/installation.js";
import { writeRemoval } from "@/writer/remove.js";
import { writeTracking } from "@/writer/track.js";

type ApprovedOperation =
  | { kind: "track"; pending: TrackingPlan }
  | { kind: "remove"; pending: Removal }
  | {
      kind: "add" | "update";
      pending: PreparedInstallation;
      packages: "allow" | "skip" | "deny";
    };

const checkWriteSession = Effect.fnUntraced(function* (plannedCwd: string) {
  const { cwd } = yield* WriteSession;
  if (plannedCwd !== cwd)
    return yield* new ValidationError({ message: "The plan belongs to a different project." });
  // Review can run project code. Recheck before saving originals or writing files.
  yield* assertNoPendingOperation(cwd);
  return cwd;
});

// Only internal plans rebuilt under the lock reach the writers. A declined
// optional CLI install differs from refusing a required package command.
export const applyOperation = Effect.fnUntraced(function* (operation: ApprovedOperation) {
  const plannedCwd =
    operation.kind === "track" || operation.kind === "remove"
      ? operation.pending.cwd
      : operation.pending.plan.cwd;
  const cwd = yield* checkWriteSession(plannedCwd);
  if (operation.kind === "track") return yield* writeTracking(operation.pending);
  if (operation.kind === "remove") return yield* writeRemoval(operation.pending);
  const { packages } = operation.pending.executionPlan;
  if (packages.kind === "install" && operation.packages === "deny")
    return yield* new ValidationError({
      message: "Package installation was not approved. Nothing was applied.",
    });
  yield* writeInstallation(
    operation.kind,
    operation.pending,
    operation.packages === "allow" && packages.kind === "install"
      ? installPackages(cwd, packages.commands)
      : undefined,
  );
});

export const saveOriginals = Effect.fnUntraced(function* (pending: ReturnType<typeof noChanges>) {
  const cwd = yield* checkWriteSession(pending.cwd);
  yield* readExpectedLockfile(cwd, pending.lockHash);
  return yield* saveBases(cwd, pending.bases);
});

// Optional caching happens only after a successful installation. Required
// portable and explicit originals are saved by the writer before commit.
export const cachePrivateOriginals = Effect.fnUntraced(function* (pending: Installation) {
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
