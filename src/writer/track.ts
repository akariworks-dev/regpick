import { readExpectedLockfile } from "@/execution/lockfile/reader.js";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import { LockfileWriter } from "@/execution/lockfile/service.js";
import { verifyExecutionFiles } from "@/transactions/commit.js";
import type { TrackingPlan } from "@/project/track.js";
import { saveBases } from "./bases.js";

export const writeTracking = ({ cwd, next, lockHash, changes, executionPlan }: TrackingPlan) =>
  Effect.gen(function* () {
    if (!next)
      return yield* new ValidationError({
        message: "Only verified, new components can be tracked.",
      });
    const lock = yield* LockfileWriter;
    yield* readExpectedLockfile(cwd, lockHash);
    // One conditional atomic state write. Immutable cache entries may safely
    // outlive a failed write, and no source, package manager or journal is touched.
    yield* saveBases(cwd, changes);
    yield* verifyExecutionFiles(cwd, executionPlan);
    yield* lock.write(cwd, next, lockHash);
  });
