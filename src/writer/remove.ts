import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import { ValidationError } from "@/core/errors.js";
import { inspectRemoval, type Removal } from "@/project/remove.js";
import { checkOwnership } from "@/workflows/resources.js";
import { commitChanges } from "@/transactions/commit.js";

export const writeRemoval = (pending: Removal) =>
  Effect.gen(function* () {
    const { cwd, next, selected, inspection, lockHash, documents } = pending;
    yield* readExpectedLockfile(cwd, lockHash);
    yield* checkOwnership(cwd, pending.resources);
    if (
      !isDeepStrictEqual(
        inspection,
        yield* inspectRemoval(cwd, selected, documents, pending.resources.files),
      )
    )
      return yield* new ValidationError({
        message: "Removal targets changed while planning. Retry the command.",
      });
    yield* commitChanges({
      command: "remove",
      cwd,
      lockHash,
      next,
      executionPlan: pending.executionPlan,
    });
  });
