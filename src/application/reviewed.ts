import { operationError, PackageCommandError } from "@/core/errors.js";
import { Cause, Effect } from "effect";
import type { reference } from "@/project/contract.js";
import { planOperation } from "@/project/operations.js";
import type { ProjectContext } from "@/projectOptions.js";
import { withWriteSession } from "@/transactions/session.js";
import { applyOperation } from "./apply.js";

export const applyReviewed = (
  context: ProjectContext,
  ref: typeof reference.Type,
  packages: "allow" | "deny",
) =>
  withWriteSession(
    context.cwd,
    { pending: Effect.succeed({ status: "recovery_required" } as const) },
    Effect.gen(function* () {
      const result = yield* planOperation(context, ref.request, ref.answers);
      if (result.status !== "ready" || result.planId !== ref.planId)
        return { status: "stale" } as const;
      const operation =
        result.kind === "track" || result.kind === "remove" ? result : { ...result, packages };
      const outcome = yield* applyOperation(operation);
      return { status: "applied", planId: ref.planId, packages: outcome } as const;
    }),
  ).pipe(
    // Wait for the lock finalizer before converting post-commit failures
    // into receipts. Planning failures still go to the normal SDK boundary.
    Effect.catchCauseIf(
      (cause) => Cause.squash(cause) instanceof PackageCommandError,
      (cause) =>
        Effect.succeed({
          status: "packages_failed",
          planId: ref.planId,
          error: operationError(cause),
        } as const),
    ),
  );
