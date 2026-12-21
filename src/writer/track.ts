import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import { LockfileWriter } from "@/execution/lockfile/service.js";
import { verifyWriteSession } from "@/transactions/session.js";
import { verifyExecutionFiles } from "@/transactions/commit.js";
import type { ReadyTracking } from "@/project/track.js";
import { saveBases } from "./bases.js";

export const writeTracking = (pending: ReadyTracking) =>
  Effect.gen(function* () {
    const { result, cwd, next, lockHash, changes, executionPlan } = pending;
    if (result.status !== "ready" || !next || executionPlan?.kind !== "tracking" || !changes.length)
      return yield* new ValidationError({
        message: "Only verified, new components can be tracked.",
      });
    const lock = yield* LockfileWriter;
    yield* readExpectedLockfile(cwd, lockHash);
    // One conditional atomic state write. Immutable cache entries may safely
    // outlive a failed write, and no source, package manager or journal is touched.
    yield* saveBases(cwd, changes);
    yield* verifyExecutionFiles(cwd, executionPlan);
    yield* verifyWriteSession(cwd);
    yield* lock.write(cwd, next, lockHash);
  });
