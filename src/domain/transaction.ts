// Each durable journal marker has one legal successor and one recovery
// policy. commit_files can straddle the atomic lockfile replacement.
const finished = { next: null, recover: "cleanup_journal" } as const;
const phases = {
  write_journal: { next: "commit_files", recover: "rollback_files" },
  commit_files: { next: "commit_lockfile", recover: "rollback_full" },
  commit_lockfile: { next: "reconcile_deps", recover: "warn_deps_incomplete" },
  reconcile_deps: finished,
} as const;

export type TransactionStep = keyof typeof phases;
export const transactionSteps = Object.keys(phases) as TransactionStep[];

export function transactionState({
  lastCompletedStep,
  installDependencies,
}: {
  lastCompletedStep: TransactionStep;
  installDependencies: boolean;
}) {
  if (lastCompletedStep === "commit_lockfile" && !installDependencies) return finished;
  return phases[lastCompletedStep];
}
