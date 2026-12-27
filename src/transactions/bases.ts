import { collectBases } from "@/engine/originals.js";
import { verifyWriteSession } from "./session.js";
import { Effect } from "effect";
import type { ComponentChange } from "@/domain/changeSet.js";
import { writePortableBase } from "@/adapters/portableBases.js";
import { openProjectCache, writeCache } from "@/adapters/cacheEffect.js";

// Save only the post-transform registry content corresponding to a tracked
// hash. Never populate a missing base with the user's working copy.
export const saveBases = (
  cwd: string,
  changes: readonly ComponentChange[],
  includePrivate = true,
) =>
  Effect.gen(function* () {
    const verify = verifyWriteSession(cwd);
    const { local, portable } = collectBases(changes, includePrivate);
    if (local.size) {
      const cache = yield* openProjectCache(cwd);
      yield* Effect.forEach(
        local,
        ([hash, content]) =>
          verify.pipe(Effect.andThen(writeCache(() => cache.write("base", hash, content)))),
        { concurrency: 8, discard: true },
      );
    }
    yield* Effect.forEach(
      portable,
      ([hash, content]) => verify.pipe(Effect.andThen(writePortableBase(cwd, hash, content))),
      {
        concurrency: 8,
        discard: true,
      },
    );
    return local.size + portable.size;
  });
