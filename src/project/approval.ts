import { configIdentity } from "@/configuration/identity.js";
import type { Removal } from "./remove.js";
import type { ReadyTracking } from "./track.js";
import type { Operation } from "./contract.js";
import path from "node:path";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import type { Snapshot } from "@/domain/changeSet.js";
import { componentsSource } from "@/domain/namespaces.js";
import type { UpdateIntent } from "@/domain/models/intent.js";
import { builtIns } from "@/execution/packageManagers/strategy.js";
import { FileSystemPort } from "@/execution/fs/port.js";
import { ConfigTag } from "@/configuration/port.js";
import { deletionBackups, documentInputs } from "@/engine/executionPlan.js";
import type { PreparedInstallation } from "@/workflows/changes.js";
import type { Decision } from "@/engine/review.js";

// Preserve operation and dependency order but ignore object property order.
// The digest is an equality check. It never grants permission to apply a plan.
export function fingerprint(value: unknown) {
  return computeHash(
    JSON.stringify(value, (_key, entry: unknown) => {
      if (entry && typeof entry === "object" && !Array.isArray(entry))
        return Object.fromEntries(
          Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      return entry;
    }),
  );
}

export const changedPlan = () =>
  new ValidationError({
    message:
      "The update no longer matches --expect-plan. Review a new update --diff before applying changes.",
  });

export type ApprovalScope =
  | { kind: "update" }
  | { kind: "add"; skippedInputs: readonly { path: string; before: Snapshot }[] };

export const installationInputs = Effect.fnUntraced(function* ({
  bases,
  packages,
  plan: { cwd },
  manifest,
}: Pick<PreparedInstallation, "bases" | "packages" | "plan" | "manifest">) {
  const fs = yield* FileSystemPort;
  const hasPackages = packages.dependencies.length + packages.devDependencies.length > 0;
  const inputs: string[] = [];
  if (bases.some((change) => change.source === componentsSource))
    inputs.push("components.json", "tsconfig.json", "tsconfig.app.json", "jsconfig.json");
  const configFiles: Record<string, string | null> = {};
  if (hasPackages) {
    configFiles["package.json"] = manifest.hash;
    for (const manager of builtIns) inputs.push(...manager.lockfiles);
  }
  for (const name of inputs) {
    const file = path.join(cwd, name);
    configFiles[name] = (yield* fs.pathExists(file)) ? computeHash(yield* fs.readFile(file)) : null;
  }
  return configFiles;
});

export const installationPlanId = (
  flags: UpdateIntent["flags"],
  pending: PreparedInstallation,
  decisions: readonly Decision[],
  operation: ApprovalScope,
) =>
  Effect.gen(function* () {
    const { bases, packages, manifest, configFiles, warnings, executionPlan } = pending;
    const { cwd } = flags;
    const config = yield* ConfigTag;
    const fs = yield* FileSystemPort;
    const { resolved: root } = yield* fs.inspectPath(cwd);
    const files = new Map(
      executionPlan.targets.filter((op) => op.resource === "file").map((op) => [op.id, op]),
    );
    const scope = bases.map((change) => ({
      source: change.source,
      item: {
        name: change.item.name,
        version: change.item.version ?? null,
        type: change.item.type,
        description: change.item.description,
        title: change.item.title,
        adapter: change.item.sourceMeta.type,
        origin: change.item.sourceMeta.originalSource,
        inheritedHash: change.item.sourceMeta.inheritedHash,
        files: change.item.files.map(({ content, ...file }) => ({
          ...file,
          ...(content !== undefined && { hash: computeHash(content) }),
        })),
      },
      changed: change.changed,
      // These records precede buildChangeSet's generated installation timestamp.
      record: change.record,
      detached: change.detached,
      files: change.files.map((file) => {
        const target = files.get(file.id);
        return {
          path: file.path,
          target: path.relative(root, file.before.resolved).split(path.sep).join("/"),
          action: file.action,
          issue: file.mergeIssue,
          before: file.before.hash,
          incoming: file.hash,
          after: target ? target.after : file.before.hash,
        };
      }),
    }));
    return fingerprint({
      format: operation.kind === "add" ? "regpick.add.v1" : "regpick.update.v2",
      ...(operation.kind === "add" && { skippedInputs: operation.skippedInputs }),
      execution: executionPlan.packages,
      decisions: [...decisions].sort((a, b) => a.id.localeCompare(b.id)),
      options: {
        merge: !!flags.merge,
        overwrite: !!flags.overwrite,
        saveBase: executionPlan.saveBase,
        portable: !!flags.portable,
        skipPackages: executionPlan.packages.kind === "offline",
        registry: flags.registry ?? null,
        components: [...(flags.components ?? [])].sort(),
        exclude: [...(flags.exclude ?? [])].sort(),
      },
      project: { ...configIdentity(config), configFiles },
      previous: pending.lockHash,
      ...documentInputs(executionPlan),
      scope,
      packages,
      warnings,
      declarations: Object.fromEntries(manifest.declarations),
    });
  });

export function removalPlanId(request: Extract<Operation, { kind: "remove" }>, pending: Removal) {
  const { result, root, snapshots } = pending.inspection;
  return fingerprint({
    format: "regpick.remove.v1",
    request,
    previous: pending.lockHash,
    next: pending.next,
    inspection: { result, root, snapshots, backups: deletionBackups(pending.executionPlan) },
    ...documentInputs(pending.executionPlan),
  });
}

export function trackingPlanId(
  request: Extract<Operation, { kind: "track" }>,
  pending: ReadyTracking,
) {
  const { result, lockHash, config, candidates } = pending;
  // The resolved Git object ID and local hashes are binding, even when a
  // different working copy would also qualify for metadata-only tracking.
  return fingerprint({
    format: "regpick.track.v1",
    request,
    config,
    previous: lockHash,
    commit: result.commit,
    ...documentInputs(pending.executionPlan),
    components: result.components.map(({ files, ...component }) => ({
      ...component,
      files: files.map((file) => ({ ...file, diff: undefined })),
    })),
    candidates: candidates.map(({ record, files }) => ({
      record,
      files: files.map(({ path, before, hash }) => ({ path, before, hash })),
    })),
  });
}
