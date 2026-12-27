import { Effect, Result } from "effect";
import path from "node:path";
import { type AppError, ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import type { Snapshot } from "@/domain/changeSet.js";
import { isStatePath, type FileBackup } from "@/domain/models/state.js";
import { directoryConflict, isGitMetadata, isProjectRelativePath } from "@/domain/pathPolicy.js";
import type { CheckedWrite, Write } from "@/domain/models/plan.js";
import { ProjectReader } from "./port.js";

// Bound speculative reads and consume results in input order. A later I/O
// failure must not mask an earlier policy error or change the approval digest.
const batchSize = 8;
function* batches<T>(items: readonly T[]) {
  for (let start = 0; start < items.length; start += batchSize)
    yield items.slice(start, start + batchSize);
}

function readBatch<T, A, E>(items: readonly T[], read: (item: T) => Effect.Effect<A, E>) {
  return Effect.forEach(items, (item) => Effect.result(read(item)), { concurrency: batchSize });
}

// Registry authors can check the same output policy without reading the
// contents of any existing installation or project files.
export const resolveTargets = <R>(
  cwd: string,
  targets: string[],
  allowOutside: Effect.Effect<boolean, AppError, R>,
  purpose?: "recorded",
) =>
  Effect.gen(function* () {
    const fs = yield* ProjectReader;
    const { resolved: root } = yield* fs.inspectPath(cwd);
    const paths = new Set<string>();
    const blocked = new Map<string, string>();
    const destinations = [];
    for (const batch of batches(targets)) {
      const absolutePaths = batch.map((id) => path.resolve(cwd, id));
      const results = yield* readBatch(absolutePaths, (file) => fs.inspectPath(file, purpose));
      for (const [index, id] of batch.entries()) {
        const result = results[index];
        if (Result.isFailure(result)) return yield* result.failure;
        const absolute = absolutePaths[index];
        const { resolved, exists, regular, blockedBy } = result.success;
        const relative = path.relative(cwd, absolute);
        const physical = path.relative(root, resolved);
        const inside = isProjectRelativePath(relative) && isProjectRelativePath(physical);
        if (!inside && !(yield* allowOutside)) {
          return yield* new ValidationError({
            message: `Refusing to access a path outside project: ${absolute}`,
          });
        }
        if (isGitMetadata(relative) || isGitMetadata(physical))
          return yield* new ValidationError({
            message: `Protected Git metadata path: ${absolute}`,
          });
        if (isStatePath(relative) || isStatePath(physical)) {
          return yield* new ValidationError({
            message: "Cannot install files over regpick state files.",
          });
        }
        if (purpose && blockedBy) {
          // A blocker is never a read, write or backup destination. Report
          // the logical path, without disclosing a resolved checkout path.
          blocked.set(id, path.relative(cwd, blockedBy).split(path.sep).join("/") || ".");
          continue;
        }
        if (exists && !regular) {
          return yield* new ValidationError({ message: `Expected a regular file: ${absolute}` });
        }
        if (paths.has(resolved)) {
          return yield* new ValidationError({
            message: `Multiple registry files target the same path: ${absolute}. Check resolve.targets and file targets.`,
          });
        }
        paths.add(resolved);
        destinations.push({ id, resolved, exists, inside });
      }
    }
    // Recorded paths have already passed ownership checks, which collect
    // these collisions as findings for status and doctor.
    const conflict = !purpose && directoryConflict(paths);
    if (conflict) return yield* conflict;
    return { root, destinations, blocked };
  });

export const inspectTargets = <R>(
  cwd: string,
  targets: string[],
  allowOutside: Effect.Effect<boolean, AppError, R>,
  writes: readonly Write[] | "recorded" = [],
) =>
  Effect.gen(function* () {
    const fs = yield* ProjectReader;
    const backups: FileBackup[] = [];
    const plannedHashes: Record<string, string> = {};
    const checked: CheckedWrite[] = [];
    const byId = new Map((writes === "recorded" ? [] : writes).map((file) => [file.id, file]));
    const snapshots = new Map<string, Snapshot>();
    let hasExternalFiles = false;
    const { root, destinations, blocked } = yield* resolveTargets(
      cwd,
      targets,
      allowOutside,
      writes === "recorded" ? writes : undefined,
    );
    for (const batch of batches(destinations)) {
      const hashes = yield* readBatch(batch, ({ exists, resolved }) =>
        exists
          ? Effect.map(fs.readFile(resolved), (content) => computeHash(content))
          : Effect.succeed(null),
      );
      for (const [index, { id, resolved, inside }] of batch.entries()) {
        const result = hashes[index];
        if (Result.isFailure(result)) return yield* result.failure;
        const hash = result.success;
        snapshots.set(id, { resolved, hash });
        const write = byId.get(id);
        if (!write) continue;
        checked.push({
          id: path.resolve(cwd, id),
          resolved,
          content: write.content,
          expectedHash: hash,
        });
        // Only new files inside the project are eligible for automatic removal.
        if (!inside) hasExternalFiles = true;
        // Recovery can start through a different alias of this checkout.
        else if (hash === null) plannedHashes[resolved] = computeHash(write.content);
        else
          backups.push({
            path: path.relative(root, resolved),
            before: hash,
            after: computeHash(write.content),
          });
      }
    }
    return { root, backups, snapshots, checked, plannedHashes, hasExternalFiles, blocked };
  });

// Preserve both the logical target and its current physical destination.
export const resolveLocations = (
  cwd: string,
  paths: ReadonlySet<string>,
  fs: Pick<typeof ProjectReader.Service, "inspectPath">,
  known?: ReadonlyMap<string, string>,
) =>
  Effect.gen(function* () {
    const locations = new Map(known);
    const missing = [...paths].filter((relative) => !locations.has(relative));
    for (const batch of batches(missing)) {
      const results = yield* readBatch(batch, (relative) =>
        fs.inspectPath(path.resolve(cwd, relative)),
      );
      for (const [index, result] of results.entries()) {
        if (Result.isFailure(result)) return yield* result.failure;
        locations.set(batch[index], result.success.resolved);
      }
    }
    return locations;
  });

// Check the physical destination before reading through a logical path.
export const readSnapshot = (id: string, expected: Snapshot, message: string) =>
  Effect.gen(function* () {
    const fs = yield* ProjectReader;
    const target = yield* fs.inspectPath(id);
    if (target.resolved !== expected.resolved || target.exists !== (expected.hash !== null))
      return yield* new ValidationError({ message });
    if (!target.exists) return "";
    if (!target.regular) return yield* new ValidationError({ message });
    const bytes = yield* fs.readFile(target.resolved);
    if (computeHash(bytes) !== expected.hash) return yield* new ValidationError({ message });
    return bytes;
  });
