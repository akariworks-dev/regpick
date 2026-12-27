import { collectBases } from "@/engine/originals.js";
import { verifyWriteSession } from "./session.js";
import { Effect } from "effect";
import type { ComponentChange } from "@/domain/changeSet.js";
import { ValidationError } from "@/core/errors.js";
import { readPortableBase, writePortableBase } from "@/adapters/portableBases.js";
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

// A saved original may disappear before the lockfile is published. Check
// the selected records, including retained files absent from the write list.
// Identical originals need only one read, even across components.
export const verifyPortableBases = Effect.fnUntraced(function* (
  cwd: string,
  changes: readonly ComponentChange[],
) {
  const required = new Map<string, string>();
  const missing = (path: string) =>
    new ValidationError({
      message: `Missing portable base for ${path}. Restore the original before retrying.`,
    });
  for (const { record } of changes) {
    if (!record.portableBases) continue;
    for (const { path, hash } of record.files) {
      if (!hash) return yield* missing(path);
      required.set(hash, path);
    }
  }
  yield* Effect.forEach(
    required,
    ([hash, path]) =>
      Effect.gen(function* () {
        if ((yield* readPortableBase(cwd, hash)) === undefined) return yield* missing(path);
      }),
    { concurrency: 8, discard: true },
  );
});
