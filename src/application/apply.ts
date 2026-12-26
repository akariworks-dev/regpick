import { InputLayer } from "@/adapters/fs/snapshot.js";
import { readSnapshot } from "@/adapters/fs/targets.js";
import { sourceWrites, type TargetOperation } from "@/engine/operationPlan.js";
import { Effect } from "effect";
import { verifyProjectInputs } from "@/configuration/sources.js";
import { isPlannedPackages } from "@/domain/models/plan.js";
import { isSha256 } from "@/core/digest.js";
import { ValidationError } from "@/core/errors.js";
import { readExpectedLockfile } from "@/adapters/lockfile/reader.js";
import type { Removal } from "@/planning/remove.js";
import type { ReadyTracking } from "@/planning/track.js";
import { verifyIdleSession } from "@/transactions/session.js";
import type { PreparedInstallation, NoChanges } from "@/planning/changes.js";
import { commitChanges, commitTracking } from "@/transactions/commit.js";
import { saveBases } from "@/transactions/bases.js";
import { checkInstallation } from "@/planning/installation.js";
import { recheckRemoval } from "@/planning/remove.js";
import { readPackageDeclarations } from "@/planning/dependencies.js";
import { isDeepStrictEqual } from "node:util";

type ApprovedInstallation = {
  kind: "add" | "update";
  pending: PreparedInstallation;
  packages: "allow" | "skip" | "deny";
};

type ApprovedOperation =
  | { kind: "track"; pending: ReadyTracking }
  | { kind: "remove"; pending: Removal }
  | ApprovedInstallation;

// Commit checks source targets itself. When saving originals first, check
// them before even the immutable base store can change.
const verifyBeforeBases = (targets: readonly Pick<TargetOperation, "path" | "id" | "before">[]) =>
  Effect.forEach(
    targets,
    (op) =>
      readSnapshot(
        op.id,
        op.before,
        "Target changed while planning: " + op.path + ". Retry the command.",
      ),
    { concurrency: 8, discard: true },
  );

// Only internal plans rebuilt under the lock reach the writers. A declined
// optional CLI install differs from refusing a required package command.
export const applyOperation = Effect.fnUntraced(function* (operation: ApprovedOperation) {
  const cwd = yield* verifyIdleSession(operation.pending.cwd);
  if (operation.kind === "remove") {
    const { pending } = operation;
    yield* readExpectedLockfile(cwd, pending.lockHash);
    yield* verifyProjectInputs(cwd, pending.inputs);
    yield* recheckRemoval(pending);
    yield* commitChanges(pending);
    return "none" as const;
  }
  if (operation.kind === "track") {
    const { pending } = operation;
    if (
      pending.result.status !== "ready" ||
      !pending.next ||
      pending.command !== "track" ||
      !pending.changes.length
    )
      return yield* new ValidationError({
        message: "Only verified, new components can be tracked.",
      });
    yield* readExpectedLockfile(cwd, pending.lockHash);
    yield* verifyProjectInputs(cwd, pending.inputs);
    yield* verifyBeforeBases(pending.targets);
    yield* saveBases(cwd, pending.changes);
    yield* verifyProjectInputs(cwd, pending.inputs);
    yield* commitTracking(pending);
    return "none" as const;
  }
  const { pending } = operation;
  if (
    pending.stage !== "reviewed" ||
    pending.candidate ||
    pending.command !== operation.kind ||
    !isPlannedPackages(pending.packageExecution) ||
    typeof pending.saveBase !== "boolean" ||
    typeof pending.allowOutside !== "boolean" ||
    typeof pending.planId !== "string" ||
    !isSha256(pending.planId)
  )
    return yield* new ValidationError({ message: "Invalid installation plan." });
  const packages = pending.packageExecution;
  if (
    packages.kind === "install" &&
    operation.packages !== "allow" &&
    operation.packages !== "skip"
  )
    return yield* new ValidationError({
      message: "Package installation was not approved. Nothing was applied.",
    });
  const install = operation.packages === "allow" && packages.kind === "install";
  yield* checkInstallation(pending);
  // The snapshot already covers the full manifest. Parse it again only to
  // explain an invalid file or changed declarations after a failed check.
  yield* verifyProjectInputs(cwd, pending.inputs).pipe(
    Effect.catch((mismatch) =>
      Effect.gen(function* () {
        const declarations = yield* readPackageDeclarations(cwd).pipe(Effect.provide(InputLayer));
        if (!isDeepStrictEqual(pending.declarations, declarations))
          return yield* new ValidationError({
            message: "Project package declarations changed while planning. Retry the command.",
          });
        return yield* mismatch;
      }),
    ),
  );
  if (pending.saveBase || pending.bases.some((change) => change.record.portableBases)) {
    yield* readExpectedLockfile(cwd, pending.lockHash);
    yield* verifyBeforeBases(pending.targets);
    yield* saveBases(cwd, pending.bases, pending.saveBase);
    yield* verifyProjectInputs(cwd, pending.inputs);
  }
  yield* commitChanges(pending, install);
  if (install) return "installed" as const;
  return packages.kind === "none" ? ("none" as const) : ("deferred" as const);
});

export const saveOriginals = Effect.fnUntraced(function* (pending: NoChanges) {
  if (pending.candidate)
    return yield* new ValidationError({ message: "Candidates are read-only." });
  const cwd = yield* verifyIdleSession(pending.cwd);
  yield* readExpectedLockfile(cwd, pending.lockHash);
  yield* verifyProjectInputs(cwd, pending.inputs);
  yield* verifyBeforeBases(pending.bases.flatMap((change) => change.files));
  return yield* saveBases(cwd, pending.bases);
});

// Optional caching happens only after a successful installation. Required
// portable and explicit originals are saved by the writer before commit.
export const applyCommandInstallation = Effect.fnUntraced(function* (
  review: ApprovedInstallation & { autoBase?: boolean },
) {
  yield* applyOperation(review);
  const { pending, autoBase } = review;
  if (!autoBase) return 0;
  const writes = new Set(sourceWrites(pending.targets).map(({ id }) => id));
  if (!writes.size) return 0;
  return yield* cachePrivateOriginals(pending, writes).pipe(
    Effect.catch(() => Effect.succeed("failed" as const)),
  );
});

const cachePrivateOriginals = Effect.fnUntraced(function* (
  pending: PreparedInstallation,
  writes: ReadonlySet<string>,
) {
  const cwd = yield* verifyIdleSession(pending.cwd);
  return yield* saveBases(
    cwd,
    pending.changes
      .filter((change) => !change.record.portableBases)
      .map((change) => ({
        ...change,
        files: change.files.filter((file) => writes.has(file.id)),
      })),
  );
});
