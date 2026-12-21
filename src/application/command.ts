import { Effect } from "effect";
import type { CommandIntent } from "@/domain/models/intent.js";
import { rejectPending, withWriteSession } from "@/transactions/session.js";
import type { RecoveryReporter } from "@/transactions/recover.js";

export type WriteIntent = Extract<
  CommandIntent,
  { command: "config" | "registry" | "init" | "pack" | "track" | "remove" | "add" | "update" }
>;

function recoveryPolicy(intent: WriteIntent) {
  switch (intent.command) {
    case "registry":
    case "config":
    case "track":
      return "reject";
    case "pack":
      return intent.flags.format === "shadcn" ? "reject" : "recover";
    case "update":
      return intent.flags.expectPlan || intent.flags.guidedUpdate ? "reject" : "recover";
    case "add":
    case "remove":
    case "init":
      return "recover";
  }
}

export function runWriteCommand<A, E, R>(
  intent: WriteIntent,
  report: RecoveryReporter,
  program: Effect.Effect<A, E, R>,
) {
  return withWriteSession(
    intent.flags.cwd,
    recoveryPolicy(intent) === "recover" ? { recover: report } : rejectPending,
    program,
  );
}
