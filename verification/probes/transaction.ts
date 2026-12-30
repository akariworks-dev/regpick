import { observe } from "./core.js";

export type TransactionStep =
  | "write_journal"
  | "commit_files"
  | "commit_lockfile"
  | "reconcile_deps";
type Recovery =
  | "stop"
  | "rollback_files"
  | "rollback_full"
  | "cleanup_journal"
  | "warn_deps_incomplete";
type Phase = { next: TransactionStep | null; before: Recovery; after: Recovery };
type Table = Record<"project" | "packages", Record<TransactionStep, Phase>>;

export const phases = await observe<Table>("phases");
