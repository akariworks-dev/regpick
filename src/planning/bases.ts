import path from "node:path";
import { ValidationError } from "@/core/errors.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { collectBases } from "@/engine/originals.js";
import type { ComponentChange } from "@/domain/changeSet.js";
import { isSha256 } from "@/core/digest.js";
import { Effect } from "effect";
import type { BaseReport, InspectionResult, RevisionState } from "@/domain/models/inspection.js";
import {
  BASE_DIRECTORY,
  LOCKFILE_NAME,
  type ProjectState,
  type InstalledComponent,
} from "@/domain/models/state.js";
import type { InstallationHistory } from "@/adapters/history.js";
import {
  readPortableBase,
  portableBaseNames,
  verifiedPortableBase,
} from "@/adapters/portableBases.js";
import { computeHash } from "@/core/hash.js";
import { openProjectCache, useCache } from "@/adapters/cacheEffect.js";

// A retained file is absent from the write list, but portable storage applies
// to the entire component. Pin each required original to the reviewed inputs.
// Never migrate private cache entries or adopt the working tree on a skip.
export const checkRetainedBases = (cwd: string, scope: readonly ComponentChange[]) =>
  Effect.gen(function* () {
    const inputs = yield* ProjectInputs;
    const checked = new Set<string>();
    for (const file of collectBases(scope, false).retained) {
      const { hash } = file;
      if (hash && checked.has(hash)) continue;
      const base = hash && (yield* verifiedPortableBase(cwd, hash));
      if (!hash || !base)
        return yield* new ValidationError({
          message: `Missing verified portable base for skipped tracked file ${file.path}. Restore the original or review regpick update --portable --diff before retrying.`,
        });
      inputs.skippedTarget(path.join(cwd, BASE_DIRECTORY, hash), { hash, resolved: base.resolved });
      checked.add(hash);
    }
  });

// Share only the private cache location within this operation. Every read
// still checks the current bytes, including concurrent reads of the same hash.
export const makeBaseReader = Effect.fnUntraced(function* (cwd: string) {
  const cache = yield* Effect.cached(openProjectCache(cwd));
  return Effect.fnUntraced(function* (hash: string | undefined, portable = false) {
    if (!hash) return;
    if (portable) return yield* readPortableBase(cwd, hash);
    const store = yield* cache;
    const base = yield* useCache(() => store.read("base", hash));
    return base !== undefined && computeHash(base) === hash ? base : undefined;
  });
});

export type BaseReader = Effect.Success<ReturnType<typeof makeBaseReader>>;

function compareHead(history: InstallationHistory | undefined, path: string, hash: string | null) {
  if (!history) return Effect.succeed("unavailable" as const);
  return history.hash(path).pipe(
    Effect.match({
      onSuccess: (stored): RevisionState =>
        stored === null ? "missing" : stored === hash ? "matches" : "different",
      onFailure: () => "unavailable" as const,
    }),
  );
}

// Use the same storage and verification as --merge. Never fall back to a
// private copy for portable records or treat the working tree as an original.
export const inspectBases = (
  readMergeBase: BaseReader,
  record: InstalledComponent,
  details = false,
  revision?: { history?: InstallationHistory },
) =>
  Effect.gen(function* () {
    const storage = record.portableBases ? "portable" : "private";
    const files = yield* Effect.forEach(
      record.files,
      ({ path, hash }) =>
        Effect.gen(function* () {
          if (!hash || !isSha256(hash)) return { path, status: "unknown_hash" as const };
          const status = yield* readMergeBase(hash, record.portableBases).pipe(
            Effect.match({
              onSuccess: (base) =>
                base === undefined ? ("missing" as const) : ("verified" as const),
              onFailure: () => "unreadable" as const,
            }),
          );
          if (!revision || !record.portableBases) return { path, status };
          const head = yield* compareHead(revision.history, BASE_DIRECTORY + "/" + hash, hash);
          return { path, status, head };
        }),
      { concurrency: 8 },
    );
    return {
      storage,
      total: files.length,
      verified: files.filter((f) => f.status === "verified").length,
      unreadable: files.filter((f) => f.status === "unreadable").length,
      ...(details && { files }),
    } satisfies BaseReport;
  });

export const summarizeBases = (
  components: InspectionResult["components"],
  history: InstallationHistory | undefined,
  lockHash: string | null,
) =>
  Effect.gen(function* () {
    const lockfile = yield* compareHead(history, LOCKFILE_NAME, lockHash);
    let total = 0,
      verified = 0,
      portable = 0,
      committed = 0,
      skipped = 0;
    for (const component of components) {
      skipped += component.files.filter((file) => file.status === "skipped").length;
      const report = component.mergeBases;
      if (!report) continue;
      total += report.total;
      verified += report.verified;
      if (report.storage === "portable") {
        portable += report.verified;
        committed += report.files?.filter((file) => file.head === "matches").length ?? 0;
      }
    }
    return {
      total,
      verified,
      portable,
      committed,
      skipped,
      commit: history?.commit ?? null,
      lockfile,
      ready:
        total > 0 &&
        !skipped &&
        portable === total &&
        committed === total &&
        lockfile === "matches",
    };
  });

// HEAD presence says nothing about reachability from other branches. Keep
// this advisory separate from verification and checkout readiness.
export const unreferencedBases = (
  cwd: string,
  state: ProjectState,
  history?: InstallationHistory,
) =>
  Effect.gen(function* () {
    const names = yield* portableBaseNames(cwd);
    if (!names?.length) return;
    const referenced = new Set<string>();
    for (const component of Object.values(state.components)) {
      if (!component.portableBases) continue;
      for (const file of component.files) if (file.hash) referenced.add(file.hash);
    }
    const extra = names.filter((name) => !referenced.has(name));
    if (!extra.length) return;
    return {
      total: extra.length,
      ...(history && {
        inHead: extra.filter((name) => history.has(BASE_DIRECTORY + "/" + name)).length,
      }),
    };
  });
