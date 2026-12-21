import path from "node:path";
import { Schema as S } from "effect";
import { sha256 } from "@/core/digest.js";
import { stateRecord } from "@/domain/models/installed.js";
import { LockfileSchema } from "../lockfile/schema.js";

const transactionSteps = [
  "write_journal",
  "commit_files",
  "commit_lockfile",
  "reconcile_deps",
] as const;
export type TransactionStep = (typeof transactionSteps)[number];

export function nextTransactionStep(step: TransactionStep): TransactionStep | undefined {
  return transactionSteps[transactionSteps.indexOf(step) + 1];
}

const mode = S.Int.check(S.makeFilter((value) => value >= 0 && value <= 0o777));
const original = { path: S.NonEmptyString, before: sha256 };
// A deleted file has no on-disk permissions to inherit during restoration.
const backup = S.Union([
  stateRecord({ ...original, after: sha256, mode: S.optional(mode) }),
  stateRecord({ ...original, after: S.Null, mode }),
]);

const common = {
  backups: S.Array(backup),
  id: S.NonEmptyString,
  status: S.Literal("pending"),
  currentStep: S.Literal("transaction"),
  lastCompletedStep: S.Literals(transactionSteps),
  plannedFiles: S.Array(S.NonEmptyString),
  plannedHashes: S.Record(S.String, sha256),
  lockfileAfterHash: sha256,
  lockfilePath: S.NonEmptyString,
  hasExternalFiles: S.Boolean,
  installDependencies: S.Boolean,
};

const journal = S.Union([
  stateRecord({
    ...common,
    command: S.Literal("add"),
    lockfileWasAbsent: S.Literal(true),
    lockfileBackup: S.optionalKey(S.Never),
    lockfileBeforeHash: S.optionalKey(S.Never),
  }),
  stateRecord({
    ...common,
    command: S.Literals(["add", "update", "remove"]),
    lockfileWasAbsent: S.Literal(false),
    lockfileBackup: LockfileSchema,
    lockfileBeforeHash: sha256,
  }),
]);

function validRemoval(entry: typeof journal.Type) {
  if (entry.command !== "remove") return entry.backups.every((file) => file.after !== null);
  if (entry.plannedFiles.length || entry.installDependencies || entry.hasExternalFiles)
    return false;

  const root = path.dirname(entry.lockfilePath);
  const files = new Map<string, string | undefined>();
  const documents = new Set<string>();
  for (const record of Object.values(entry.lockfileBackup.components)) {
    const skipped = new Set(record.skippedPaths?.map((name) => path.resolve(root, name)));
    for (const file of record.files) {
      const target = path.resolve(root, file.path);
      // Ambiguous ownership cannot justify a deletion.
      files.set(target, files.has(target) || skipped.has(target) ? undefined : file.hash);
    }
    for (const field of [...(record.cssVariables ?? []), ...(record.jsonProperties ?? [])])
      if (field.managed) documents.add(field.path);
  }
  return entry.backups.every((file) =>
    file.after === null
      ? files.get(path.resolve(root, file.path)) === file.before
      : documents.has(file.path.replaceAll("\\", "/")),
  );
}

export const JournalSchema = journal.check(
  S.makeFilter(
    ({ plannedFiles, plannedHashes }) =>
      plannedFiles.length === Object.keys(plannedHashes).length &&
      plannedFiles.every((file) => Object.hasOwn(plannedHashes, file)),
    { message: "Expected exactly one hash for each planned file" },
  ),
  S.makeFilter(
    ({ backups, plannedFiles, lockfilePath }) => {
      const root = path.dirname(lockfilePath);
      const targets = new Set(plannedFiles.map((name) => path.resolve(root, name)));
      for (const file of backups) targets.add(path.resolve(root, file.path));
      return targets.size === plannedFiles.length + backups.length;
    },
    { message: "Duplicate journal target" },
  ),
  S.makeFilter(
    (entry) => entry.lastCompletedStep !== "reconcile_deps" || entry.installDependencies,
    { message: "Unexpected dependency installation step" },
  ),
  S.makeFilter(validRemoval, { message: "Invalid removal journal" }),
);

export type JournalEntry = typeof JournalSchema.Type;
