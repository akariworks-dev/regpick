import { projectMutation } from "@/adapters/mutation.js";
import { Effect } from "effect";
import { readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { FileSystemError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import { JOURNAL_NAME, LOCKFILE_NAME } from "@/domain/models/state.js";
import { transactionState } from "@/domain/transaction.js";
import { JournalSchema } from "./schema.js";
import { checkedBytes, readState, stateRevisionMatches, writeState } from "../stateFile.js";
import { discardLinkedTemp } from "../fs/files.js";
import {
  checkRollback,
  readLockfileBackup,
  saveBackups,
  discardBackups,
  prepareRestore,
} from "./backups.js";
import { JournalPort, type JournalRevision } from "./port.js";

const journalPath = (cwd: string) => path.join(cwd, JOURNAL_NAME);

// Compare directory identities only. The recorded path never selects a write target.
const checkProject = Effect.fnUntraced(function* (cwd: string, recorded: string) {
  const mismatch = (cause?: unknown) =>
    new FileSystemError({
      message:
        "Recovery journal belongs to a different project or its original directory is unavailable. Preserve the journal and backups for review.",
      cause,
    });
  if (typeof recorded !== "string" || !path.isAbsolute(recorded)) return yield* mismatch();
  const parent = path.dirname(recorded);
  if (recorded !== path.resolve(parent, LOCKFILE_NAME)) return yield* mismatch();
  if (parent === cwd) return;
  const root = yield* Effect.tryPromise({ try: () => realpath(cwd), catch: mismatch });
  if (parent === root) return;
  // A journal created through another alias can still belong to this checkout.
  if (
    path.parse(parent).root !== path.parse(root).root ||
    (yield* Effect.tryPromise({ try: () => realpath(parent), catch: mismatch })) !== root
  )
    return yield* mismatch();
});

const snapshot = Effect.fnUntraced(function* (cwd: string) {
  const state = yield* readState(
    journalPath(cwd),
    JournalSchema,
    "Preserve the journal and backups. Check permissions and recover with the Regpick version that started the operation.",
    (raw) =>
      raw && typeof raw === "object" && "currentStep" in raw && raw.currentStep !== "transaction"
        ? "Unsupported recovery journal. Preserve the journal and backups and recover with the Regpick version that started the operation."
        : undefined,
  );
  if (state.value) yield* checkProject(cwd, state.value.lockfilePath);
  return state;
});
const read = (cwd: string) =>
  Effect.map(snapshot(cwd), ({ value: entry, hash }) =>
    entry ? { entry, revision: { id: entry.id, hash } } : null,
  );

// The operation ID is stable across steps. Bind transitions and cleanup to
// the exact bytes that the current command read or successfully published.
const current = (cwd: string, revision: JournalRevision) =>
  Effect.gen(function* () {
    const { value: entry, hash } = yield* snapshot(cwd);
    if (entry?.id !== revision.id)
      return yield* new FileSystemError({ message: `Journal ID mismatch in ${journalPath(cwd)}` });
    if (hash !== revision.hash)
      return yield* new FileSystemError({
        message:
          "Journal changed during the operation. Preserve the journal and backups for review.",
      });
    return entry;
  });

// Validate the serialized representation before publishing any recovery marker.
const journalBytes = checkedBytes(JournalSchema, "Invalid recovery journal. No step recorded.");
const publish = (cwd: string, entry: typeof JournalSchema.Type, hash: string | null) =>
  journalBytes(entry).pipe(
    Effect.flatMap((bytes) =>
      writeState(journalPath(cwd), bytes, hash, hash === null ? entry.id : undefined).pipe(
        Effect.as({ id: entry.id, hash: computeHash(bytes) }),
      ),
    ),
  );

export const JournalService = JournalPort.of({
  read,
  write: (entry, cwd) =>
    checkProject(cwd, entry.lockfilePath).pipe(
      Effect.andThen(publish(cwd, entry, null)),
      Effect.tap(
        projectMutation({
          try: () => saveBackups(cwd, entry),
          catch: (cause) =>
            new FileSystemError({ message: "Failed to back up project files", cause }),
        }),
      ),
      Effect.tap((revision) => current(cwd, revision)),
    ),
  verify: (revision, cwd) => Effect.asVoid(current(cwd, revision)),
  checkRollback: (revision, cwd) =>
    Effect.gen(function* () {
      const entry = yield* current(cwd, revision);
      yield* Effect.tryPromise({
        try: () => checkRollback(cwd, entry),
        catch: (cause) => new FileSystemError({ message: String(cause), cause }),
      });
      yield* current(cwd, revision);
    }),
  // Both documents have already been validated. Guard each file operation
  // without decoding the entire installation graph again.
  verifyFileRevision: (journalHash, lockfileHash, cwd, phase) => {
    const journalMatches = stateRevisionMatches(journalPath(cwd), journalHash, phase);
    const lockMatches = stateRevisionMatches(path.join(cwd, LOCKFILE_NAME), lockfileHash, phase);
    return Effect.tryPromise({
      try: async () => {
        if (!(await journalMatches()))
          throw new Error(
            "Journal changed during the operation. Preserve the journal and backups for review.",
          );
        if (!(await lockMatches()))
          throw new Error(
            "Project lockfile changed while writing. Review the change before retrying.",
          );
      },
      catch: (cause) =>
        new FileSystemError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  },
  readLockfileBackup: (entry, cwd) =>
    Effect.tryPromise({
      try: () => readLockfileBackup(cwd, entry),
      catch: (cause) =>
        new FileSystemError({
          message: `Cannot verify lockfile backup: ${String(cause)}. Check the journal before retrying.`,
          cause,
        }),
    }),
  restore: (entry, cwd, verify) =>
    Effect.gen(function* () {
      const failed = (cause: unknown) =>
        new FileSystemError({ message: `Failed to restore backups: ${String(cause)}`, cause });
      const root = yield* Effect.tryPromise({ try: () => realpath(cwd), catch: failed });
      for (const file of entry.backups) {
        const restore = yield* Effect.tryPromise({
          try: () => prepareRestore(root, entry.id, file),
          catch: failed,
        });
        if (!restore) continue;
        yield* verify;
        yield* projectMutation({ try: restore, catch: failed });
      }
    }),
  updateStep: (revision, completedStep, cwd) =>
    Effect.gen(function* () {
      const entry = yield* current(cwd, revision);
      if (transactionState(entry).next !== completedStep)
        return yield* new FileSystemError({ message: "Invalid journal transition." });
      return yield* publish(cwd, { ...entry, lastCompletedStep: completedStep }, revision.hash);
    }),
  clear: (cwd, revision) =>
    Effect.gen(function* () {
      const entry = yield* current(cwd, revision);
      yield* projectMutation({
        try: async () => {
          await discardBackups(cwd, entry);
          await discardLinkedTemp(journalPath(cwd), entry.id);
          if (computeHash(await readFile(journalPath(cwd))) !== revision.hash)
            throw new Error("Journal changed during cleanup.");
          await rm(journalPath(cwd), { force: true });
        },
        catch: (cause) => new FileSystemError({ message: String(cause), cause }),
      });
    }).pipe(
      Effect.mapError(
        (cause) => new FileSystemError({ message: `Failed to clear ${journalPath(cwd)}`, cause }),
      ),
    ),
});
