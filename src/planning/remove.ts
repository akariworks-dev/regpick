import { isDeepStrictEqual } from "node:util";
import { registryFilter } from "./registryFilter.js";
import { Effect } from "effect";
import path from "node:path";
import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import type { RemoveIntent } from "@/domain/models/intent.js";
import type { RemovalFile, RemovalResult } from "@/domain/models/results.js";
import { isStatePath, type InstalledComponent } from "@/domain/models/state.js";
import { isGitMetadata, isProjectFile } from "@/domain/pathPolicy.js";
import type { ResourceIndex } from "@/domain/resources.js";
import { selectRemoval } from "@/domain/removePlan.js";
import { documentTargets, type Deletion, type TargetOperation } from "@/engine/operationPlan.js";
import { planFileRemoval } from "@/engine/resourcePlan.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { ProjectReader } from "@/adapters/fs/port.js";
import { readProjectState } from "@/adapters/lockfile/reader.js";
import { checkManifestRemoval } from "./dependencies.js";
import { documentView } from "./documents.js";
import { checkOwnership, prepareResources } from "./resources.js";

type Selected = ReadonlyMap<string, InstalledComponent>;

const inspectRemoval = (
  cwd: string,
  selected: Selected,
  documents: readonly TargetOperation[],
  indexed: ResourceIndex["files"],
) =>
  Effect.gen(function* () {
    const fs = yield* ProjectReader;
    const { resolved: root } = yield* fs.inspectPath(cwd);
    const deletions: Deletion[] = [];
    const components: RemovalResult["components"] = [];
    const paths = new Set<string>();
    const snapshots = [];
    for (const [key, record] of selected) {
      const files: RemovalFile[] = [];
      const skipped = new Set(record.skippedPaths?.map((file) => path.resolve(cwd, file)));
      for (const file of record.files) {
        const absolute = path.resolve(cwd, file.path);
        const relative = path.relative(cwd, absolute);
        if (!isProjectFile(cwd, absolute)) {
          files.push({ path: file.path, action: "keep_external" });
          continue;
        }
        if (isStatePath(relative) || skipped.has(absolute))
          return yield* new ValidationError({ message: `Protected removal target: ${file.path}` });
        const target = yield* fs.inspectPath(absolute, "recorded");
        const snapshot: {
          path: string;
          resolved: string;
          hash?: string;
          mode: number;
          blockedBy?: string;
        } = {
          path: file.path,
          resolved: target.resolved,
          mode: target.mode,
          blockedBy: target.blockedBy,
        };
        snapshots.push(snapshot);
        // Never follow a changed symlink or remove a directory. Only a
        // regular file at the original project-relative destination qualifies.
        let action: RemovalFile["action"];
        if (!isProjectFile(root, target.resolved)) action = "keep_external";
        else if (
          target.blockedBy ||
          isGitMetadata(relative) ||
          isGitMetadata(path.relative(root, target.resolved)) ||
          target.resolved !== path.resolve(root, relative) ||
          (target.exists && !target.regular)
        )
          action = "keep_unsafe";
        else {
          if (target.exists && file.hash)
            snapshot.hash = computeHash(yield* fs.readFile(target.resolved));
          const decision = planFileRemoval(
            indexed,
            file.path,
            key,
            target.exists ? snapshot.hash : null,
          );
          if (decision instanceof ValidationError) return yield* decision;
          action = decision.action;
          if (decision.action === "delete") {
            if (paths.has(target.resolved))
              return yield* new ValidationError({
                message: `Duplicate removal target: ${file.path}`,
              });
            paths.add(target.resolved);
            deletions.push({
              kind: "delete",
              path: relative,
              resolved: target.resolved,
              before: decision.before,
              mode: target.mode,
            });
          }
        }
        files.push({ path: file.path, action });
      }
      for (const skipped of record.skippedPaths ?? [])
        files.push({ path: skipped, action: "keep_skipped" });
      components.push({
        name: record.name,
        source: record.source ?? null,
        version: record.version ?? null,
        files,
      });
    }
    const result: RemovalResult = {
      command: "remove",
      status: "preview",
      components,
      ...documentView(documents),
    };
    return { result, deletions, root, snapshots };
  });

export const planRemoval = ({ flags }: RemoveIntent, sources: Record<string, string>) =>
  Effect.gen(function* () {
    const { value: previous, hash: lockHash } = yield* readProjectState(flags.cwd);
    const proposal = yield* selectRemoval(
      previous,
      registryFilter(flags, previous, sources),
      sources,
    );
    const { resources, documents, next } = yield* prepareResources(flags.cwd, proposal, "remove");
    const { changedOwners: selected } = proposal;
    const targets = documentTargets(documents);
    const inspection = yield* inspectRemoval(flags.cwd, selected, targets, resources.files);
    yield* checkManifestRemoval(flags.cwd, resources.packages, inspection.deletions);
    return {
      cwd: flags.cwd,
      next,
      selected,
      inspection,
      lockHash,
      command: "remove" as const,
      targets,
      resources,
      deletions: inspection.deletions,
      inputs: yield* (yield* ProjectInputs).snapshot,
    };
  });

export type Removal = Effect.Success<ReturnType<typeof planRemoval>>;

export const recheckRemoval = Effect.fnUntraced(function* (pending: Removal) {
  const { cwd, selected, targets, resources, inspection } = pending;
  yield* checkOwnership(cwd, resources, yield* ProjectReader, "remove");
  const current = yield* inspectRemoval(cwd, selected, targets, resources.files);
  if (!isDeepStrictEqual(inspection, current))
    return yield* new ValidationError({
      message: "Removal targets changed while planning. Retry the command.",
    });
});
