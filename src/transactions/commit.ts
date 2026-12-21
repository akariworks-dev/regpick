import { verifyWriteSession } from "./session.js";
import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  deletionBackups,
  type ExecutionPlan,
  type InstallationExecution,
  type RemovalExecution,
} from "@/engine/executionPlan.js";
import { FileSystemPort } from "@/execution/fs/port.js";
import { ValidationError, type InstallError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import { LOCKFILE_NAME, type ProjectState } from "@/domain/models/state.js";
import { JournalPort } from "@/execution/journal/port.js";
import { lockfileBytes, LockfileWriter } from "@/execution/lockfile/service.js";
import { writeCheckedFiles } from "@/execution/fileWriter.js";
import { inspectTargets, readSnapshot } from "@/execution/fs/targets.js";

// Tracking has only checks. For other plans verify the resulting bytes,
// including unchanged targets, before publishing the new project state.
export const verifyExecutionFiles = (cwd: string, plan: ExecutionPlan) =>
  Effect.gen(function* () {
    const changed = (file: string) =>
      plan.kind === "tracking"
        ? `Target changed while planning: ${file}. Retry the command.`
        : `Target changed while writing: ${file}. Review the pending operation before retrying.`;
    for (const op of plan.targets)
      yield* readSnapshot(
        op.id,
        { resolved: op.before.resolved, hash: op.after },
        changed(op.path),
      );
    if (plan.kind === "removal")
      for (const op of plan.deletions)
        yield* readSnapshot(
          path.resolve(cwd, op.path),
          { resolved: op.resolved, hash: null },
          changed(op.path),
        );
  });

type Commit = {
  cwd: string;
  lockHash: string | null;
  next: ProjectState;
} & (
  | {
      command: "add" | "update";
      executionPlan: InstallationExecution;
      installDependencies?: Effect.Effect<void, InstallError>;
      allowOutside: boolean;
    }
  | { command: "remove"; executionPlan: RemovalExecution }
);

// A write and a check both guard the approved snapshot. Only an explicit
// deletion from a removal plan can add a null after-hash to the journal.
const prepareCommit = Effect.fnUntraced(function* (input: Commit) {
  const { command, cwd, executionPlan } = input;
  const { targets } = executionPlan;
  const deletions = executionPlan.kind === "removal" ? executionPlan.deletions : [];
  const { root, backups, snapshots, checked, plannedHashes, hasExternalFiles } =
    yield* inspectTargets(
      cwd,
      targets.map((op) => op.id),
      Effect.succeed(input.command !== "remove" && input.allowOutside),
      targets.filter((op) => op.kind === "write"),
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
  const deleted = executionPlan.kind === "removal" ? deletionBackups(executionPlan) : [];
  return {
    root,
    checked,
    deletions,
    backups: [...deleted, ...backups],
    plannedHashes,
    hasExternalFiles,
  };
});

export const commitChanges = Effect.fnUntraced(function* (input: Commit) {
  const { command, cwd, lockHash, next, executionPlan } = input;
  const verify = verifyWriteSession(cwd);
  const installDependencies = input.command === "remove" ? undefined : input.installDependencies;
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
      installDependencies: Boolean(installDependencies),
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
  yield* verify;
  yield* writeCheckedFiles(checked, id);
  if (deletions.length) {
    const fs = yield* FileSystemPort;
    for (const op of deletions)
      yield* fs.removeProjectFile(cwd, op.path, op.before, {
        expectedPath: op.resolved,
        expectedMode: op.mode,
      });
  }
  yield* readExpectedLockfile(cwd, before.hash, "writing");
  yield* verify;
  revision = yield* journal.updateStep(revision, "commit_files", cwd);
  yield* verifyExecutionFiles(cwd, executionPlan);
  // File verification can outlive the journal revision that authorized publication.
  yield* journal.verify(revision, cwd);
  yield* verify;
  yield* lockfile.write(cwd, bytes, before.hash, id);
  yield* verify;
  revision = yield* journal.updateStep(revision, "commit_lockfile", cwd);
  // An editor or package manager can replace the lockfile after publication.
  // Keep recovery evidence if the published state is no longer present.
  yield* readExpectedLockfile(cwd, afterHash, "writing");
  if (installDependencies) {
    yield* journal.verify(revision, cwd);
    yield* verify;
    yield* installDependencies;
    yield* verify;
    revision = yield* journal.updateStep(revision, "reconcile_deps", cwd);
    yield* readExpectedLockfile(cwd, afterHash, "writing");
  }
  yield* verify;
  yield* journal.clear(cwd, revision);
});
