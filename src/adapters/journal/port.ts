import type { FileSystemError } from "@/core/errors.js";
import type { TransactionStep } from "@/domain/transaction.js";
import type { JournalEntry } from "./schema.js";
import { Context, Effect } from "effect";

export type NewTransaction = JournalEntry & {
  lastCompletedStep: "write_journal";
};

export type JournalRevision = { readonly id: string; readonly hash: string };

export class JournalPort extends Context.Service<
  JournalPort,
  {
    write(entry: NewTransaction, cwd: string): Effect.Effect<JournalRevision, FileSystemError>;
    verify(revision: JournalRevision, cwd: string): Effect.Effect<void, FileSystemError>;
    checkRollback(revision: JournalRevision, cwd: string): Effect.Effect<void, FileSystemError>;
    verifyFileRevision(
      journalHash: string,
      lockfileHash: string | null,
      cwd: string,
      phase: "commit" | "rollback",
    ): Effect.Effect<void, FileSystemError>;
    readLockfileBackup(
      entry: JournalEntry,
      cwd: string,
    ): Effect.Effect<Uint8Array, FileSystemError>;
    restore(
      entry: JournalEntry,
      cwd: string,
      verify: Effect.Effect<void, FileSystemError>,
    ): Effect.Effect<void, FileSystemError>;
    updateStep(
      revision: JournalRevision,
      completedStep: TransactionStep,
      cwd: string,
    ): Effect.Effect<JournalRevision, FileSystemError>;
    clear(cwd: string, revision: JournalRevision): Effect.Effect<void, FileSystemError>;
    read(
      cwd: string,
    ): Effect.Effect<{ entry: JournalEntry; revision: JournalRevision } | null, FileSystemError>;
  }
>()("JournalPort") {}
