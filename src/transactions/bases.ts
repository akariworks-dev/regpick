import { verifyWriteSession } from "./session.js";
import { Effect } from "effect";
import type { ComponentChange } from "@/domain/changeSet.js";
import { createProjectCache } from "@/adapters/cache.js";
import { writePortableBase } from "@/adapters/portableBases.js";
import { useCache, writeCache } from "@/adapters/cacheEffect.js";

// Save only the post-transform registry content corresponding to a tracked
// hash. Never populate a missing base with the user's working copy.
export const saveBases = (
  cwd: string,
  changes: readonly ComponentChange[],
  includePrivate = true,
) =>
  Effect.gen(function* () {
    const verify = verifyWriteSession(cwd);
    const portable = new Map<string, string>();
    const local = new Map<string, string>();
    for (const change of changes) {
      const entries = change.record.portableBases ? portable : local;
      if (entries === local && !includePrivate) continue;
      const tracked = new Map(change.record.files.map((file) => [file.path, file.hash]));
      for (const file of change.files)
        if (tracked.get(file.path) === file.hash) entries.set(file.hash, file.content);
    }
    if (local.size) {
      const cache = yield* useCache(async () => createProjectCache(cwd));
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
