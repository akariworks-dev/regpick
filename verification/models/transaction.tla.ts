import { transactionState, type TransactionStep } from "../../src/domain/transaction.js";

// Two replacements and two new files. Every action boundary is a possible crash,
// including the gap between publishing new bytes and advancing the journal.
let phase: "idle" | "writing" | "interrupted" | "recovering" | "done" | "blocked" = "idle";
let lastCompletedStep: TransactionStep = "write_journal";
let installDependencies = false;
let replaced = false;
let secondReplaced = false;
let created = false;
let secondCreated = false;
let published = false;
let installed = false;
let warned = false;

export function begin(install: boolean) {
  if (phase !== "idle") return;
  installDependencies = install;
  phase = "writing";
}

export function advance() {
  if (phase !== "writing") return;
  const { next } = transactionState({ lastCompletedStep, installDependencies });
  if (next === "commit_files") {
    if (!replaced) replaced = true;
    else if (!secondReplaced) secondReplaced = true;
    else if (!created) created = true;
    else if (!secondCreated) secondCreated = true;
    else lastCompletedStep = next;
  } else if (next === "commit_lockfile") {
    if (!published) published = true;
    else lastCompletedStep = next;
  } else if (next === "reconcile_deps") {
    if (!installed) installed = true;
    else lastCompletedStep = next;
  } else phase = "done";
}

export function crash() {
  if (phase === "writing" || phase === "recovering") phase = "interrupted";
}

export function recover() {
  if (phase !== "interrupted" && phase !== "recovering") return;
  const { recover } = transactionState({ lastCompletedStep, installDependencies });
  if (phase === "interrupted") {
    // recoverPending refuses an unexpected lockfile. Only rollback_full
    // accepts both versions, including an already-restored lockfile.
    const expected = recover !== "rollback_files" && recover !== "rollback_full";
    phase = recover !== "rollback_full" && published !== expected ? "blocked" : "recovering";
    return;
  }
  if (recover === "rollback_files" || recover === "rollback_full") {
    // A retry skips already restored bytes. Restore backups before removing
    // created files, then put back the old lockfile if publication raced us.
    if (replaced) replaced = false;
    else if (secondReplaced) secondReplaced = false;
    else if (created) created = false;
    else if (secondCreated) secondCreated = false;
    else if (recover === "rollback_full" && published) published = false;
    else phase = "done";
  } else {
    warned = recover === "warn_deps_incomplete";
    phase = "done";
  }
}

function committed() {
  return lastCompletedStep === "commit_lockfile" || lastCompletedStep === "reconcile_deps";
}

// With intact backups and no outside edits every prefix must be recoverable.
export const consistentRecovery = () =>
  phase !== "blocked" &&
  (phase !== "done" ||
    (replaced === committed() &&
      secondReplaced === committed() &&
      created === committed() &&
      secondCreated === committed() &&
      published === committed()));

export const committedBytesSurvive = () =>
  !committed() || (replaced && secondReplaced && created && secondCreated && published);

export const dependenciesAfterCommit = () => !installed || (committed() && installDependencies);

export const incompleteInstallReported = () =>
  phase !== "done" || warned === (installDependencies && lastCompletedStep === "commit_lockfile");
