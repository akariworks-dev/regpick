import { transactionState, type TransactionStep } from "@/domain/transaction.js";
import { verifyPortableBases } from "./bases.js";
import { verifyIdleSession, verifyWriteSession, WriteSession } from "./session.js";
import { readExpectedLockfile } from "@/adapters/lockfile/reader.js";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  deletionBackups,
  type OperationPlan,
  type TrackingPlan,
  type InstallationPlan,
  type RemovalPlan,
} from "@/engine/operationPlan.js";
import { ProjectWriter } from "@/adapters/fs/port.js";
import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import { LOCKFILE_NAME } from "@/domain/models/state.js";
import { JournalPort } from "@/adapters/journal/port.js";
import { lockfileBytes, LockfileWriter } from "@/adapters/lockfile/service.js";
import { writeCheckedFiles } from "@/adapters/fileWriter.js";
import { inspectTargets, readSnapshot } from "@/adapters/fs/targets.js";

// Tracking has only checks. For other plans verify the resulting bytes,
// including unchanged targets, before publishing the new project state.
const verifyExecutionFiles = (plan: OperationPlan) =>
  Effect.gen(function* () {
    const changed = (file: string) =>
      plan.command === "track"
        ? `Target changed while planning: ${file}. Retry the command.`
        : `Target changed while writing: ${file}. Review the pending operation before retrying.`;
    for (const op of plan.targets)
      yield* readSnapshot(
        op.id,
        { resolved: op.before.resolved, hash: op.after },
        changed(op.path),
      );
    if (plan.command === "remove") {
      for (const op of plan.deletions)
        yield* readSnapshot(
          path.resolve(plan.cwd, op.path),
          { resolved: op.resolved, hash: null },
          changed(op.path),
        );
    } else {
      yield* verifyPortableBases(plan.cwd, plan.command === "track" ? plan.changes : plan.bases);
    }
  });

type Commit = InstallationPlan | RemovalPlan;

// A write and a check both guard the approved snapshot. Only an explicit
// deletion from a removal plan can add a null after-hash to the journal.
const prepareCommit = Effect.fnUntraced(function* (input: Commit) {
  const { command, cwd, targets } = input;
  const deletions = input.command === "remove" ? input.deletions : [];
  const { root, backups, snapshots, checked, plannedHashes, hasExternalFiles } =
    yield* inspectTargets(
      cwd,
      targets.map((op) => op.id),
      Effect.succeed(input.command !== "remove" && input.allowOutside),
      targets.flatMap((op) => (op.kind === "write" ? [op] : [])),
    );
  for (const target of targets) {
    if (!isDeepStrictEqual(target.before, snapshots.get(target.id)))
      return yield* new ValidationError({
        message:
          command === "remove"
            ? `Document changed while planning: ${target.path}. Retry remove.`
            : `Target changed while planning: ${target.path}. Retry the command.`,
      });
  }
  const deleted = input.command === "remove" ? deletionBackups(input) : [];
  return {
    root,
    checked,
    deletions,
    backups: [...deleted, ...backups],
    plannedHashes,
    hasExternalFiles,
  };
});

export const commitChanges = Effect.fnUntraced(function* (input: Commit, approvePackages = false) {
  const { command, cwd, lockHash, next } = input;
  const verify = verifyWriteSession(cwd);
  const commands =
    approvePackages && input.command !== "remove" ? input.packageExecution.commands : [];
  const installDependencies = commands.length > 0;
  const { root, checked, deletions, backups, plannedHashes, hasExternalFiles } =
    yield* prepareCommit(input);
  const journal = yield* JournalPort;
  const lockfile = yield* LockfileWriter;
  const before = yield* readExpectedLockfile(cwd, lockHash);
  if (before.hash === null && command !== "add")
    return yield* new ValidationError({ message: "Expected an existing project lockfile." });
  const bytes = yield* lockfileBytes(next);
  const afterHash = computeHash(bytes);
  const id = randomUUID();
  // No disk mutations until the journal is durable. A failed operation leaves it for recovery.
  yield* verify;
  let revision = yield* journal.write(
    {
      id,
      status: "pending",
      currentStep: "transaction",
      lastCompletedStep: "write_journal",
      plannedFiles: Object.keys(plannedHashes),
      plannedHashes,
      backups,
      hasExternalFiles,
      installDependencies,
      ...(before.hash === null
        ? { command: "add" as const, lockfileWasAbsent: true as const }
        : {
            command,
            lockfileWasAbsent: false as const,
            lockfileBackup: before.value,
            lockfileBeforeHash: before.hash,
          }),
      lockfileAfterHash: afterHash,
      lockfilePath: path.join(root, LOCKFILE_NAME),
    },
    cwd,
  );
  let lastCompletedStep: TransactionStep = "write_journal";
  while (true) {
    const { next: step } = transactionState({ lastCompletedStep, installDependencies });
    if (!step) break;
    switch (step) {
      case "commit_files": {
        yield* verify;
        const checkRevision = journal.verifyFileRevision(revision.hash, before.hash, cwd, "commit");
        yield* writeCheckedFiles(checked, id, checkRevision);
        const fs = yield* ProjectWriter;
        for (const op of deletions) {
          yield* checkRevision;
          yield* fs.removeProjectFile(cwd, op.path, op.before, {
            expectedPath: op.resolved,
            expectedMode: op.mode,
          });
        }
        yield* readExpectedLockfile(cwd, before.hash, "writing");
        break;
      }
      case "commit_lockfile":
        yield* verifyExecutionFiles(input);
        // File checks may outlive the revision that authorized publication.
        yield* journal.verify(revision, cwd);
        yield* verify;
        yield* lockfile.write(cwd, bytes, before.hash, id);
        break;
      case "reconcile_deps": {
        const session = yield* WriteSession;
        for (const command of commands) {
          // A package manager runs project code. Re-check before each command.
          yield* readExpectedLockfile(cwd, afterHash, "writing");
          yield* journal.verify(revision, cwd);
          yield* verify;
          yield* session.runPackage(command);
        }
        break;
      }
    }
    yield* verify;
    revision = yield* journal.updateStep(revision, step, cwd);
    lastCompletedStep = step;
  }
  // Retain recovery evidence if publication was undone outside Regpick.
  yield* readExpectedLockfile(cwd, afterHash, "writing");
  yield* verify;
  yield* journal.clear(cwd, revision);
});

// Metadata-only tracking cannot write project sources or install packages.
// The conditional lockfile replacement is its only mutable publication.
export const commitTracking = Effect.fnUntraced(function* (plan: TrackingPlan) {
  const bytes = yield* lockfileBytes(plan.next);
  yield* verifyExecutionFiles(plan);
  // A journal can appear while saving bases. Tracking has no journal of its own.
  yield* verifyIdleSession(plan.cwd);
  yield* (yield* LockfileWriter).write(plan.cwd, bytes, plan.lockHash);
});
