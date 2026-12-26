import { configIdentity } from "@/configuration/identity.js";
import type { Removal } from "./remove.js";
import type { ReadyTracking } from "./track.js";
import type { ProjectRequest as Operation } from "@/sdk/project.js";
import path from "node:path";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import type { UpdateIntent } from "@/domain/models/intent.js";
import { ProjectReader } from "@/adapters/fs/port.js";
import { ConfigTag } from "@/configuration/port.js";
import type { OperationPlan } from "@/engine/operationPlan.js";
import type { ApprovalScope, PreparedInstallation } from "./changes.js";
import type { Decision } from "@/engine/review.js";

// Preserve operation and dependency order but ignore object property order.
// The digest is an equality check. It never grants permission to apply a plan.
export function fingerprint(value: unknown) {
  return computeHash(
    JSON.stringify(value, (_key, entry: unknown) => {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const sorted: Record<string, unknown> = Object.create(null);
        for (const key of Object.keys(entry).sort())
          sorted[key] = (entry as Record<string, unknown>)[key];
        return sorted;
      }
      return entry;
    }),
  );
}

export const changedPlan = () =>
  new ValidationError({
    message:
      "The update no longer matches --expect-plan. Review a new update --diff before applying changes.",
  });

// Keep the absolute paths for apply-time checks. Identical checkouts should
// have the same approval, including where symlinks point within a checkout.
function evidence(plan: OperationPlan, root = plan.cwd) {
  const relative = (base: string, file: string) =>
    path.relative(base, file).split(path.sep).join("/");
  const logical = (file: string) => relative(plan.cwd, file);
  const physical = (file: string) => relative(root, file);
  const paths = <T>(entries: Readonly<Record<string, T>>, map: (entry: T) => unknown) =>
    Object.fromEntries(Object.entries(entries).map(([file, value]) => [logical(file), map(value)]));
  const located = <T extends { resolved: string }>(entry: T) => ({
    ...entry,
    resolved: physical(entry.resolved),
  });
  const { inputs, command, next } = plan;
  const files = paths(inputs.files, located);
  // A workspace manifest can be one or several levels above the checkout.
  // Bind inherited sources in discovery order, relative to their own directory.
  const configSources = inputs.configSources?.map((file) => {
    const name = logical(file);
    const input = inputs.files[file];
    if (!name.startsWith("../") || !input) return name;
    delete files[name];
    return {
      inherited: path.basename(file),
      hash: input.hash,
      resolved: relative(path.dirname(file), input.resolved),
    };
  });
  // The old timestamp is bound by lockHash. The new one is generated for
  // each planning run, including the writer's independent reconstruction.
  const components = Object.fromEntries(
    Object.entries(next.components).map(([key, record]) => [
      key,
      { ...record, installedAt: undefined },
    ]),
  );
  return {
    format: "regpick.operation.v1",
    command,
    previous: plan.lockHash,
    next: { ...next, components },
    inputs: {
      files,
      locations: paths(inputs.locations, located),
      probes: paths(inputs.probes, (exists) => exists),
      configSources,
      modules: inputs.modules.map(({ specifier, file }) => ({ specifier, file: logical(file) })),
    },
    targets: plan.targets.map(({ kind, resource, path, before, after }) => ({
      kind,
      resource,
      path,
      before: located(before),
      after,
    })),
    ...(command === "remove" && { deletions: plan.deletions.map(located) }),
    ...((command === "add" || command === "update") && {
      execution: plan.packageExecution,
      saveBase: plan.saveBase,
      allowOutside: plan.allowOutside,
    }),
  };
}

export const installationPlanId = (
  flags: UpdateIntent["flags"],
  pending: Omit<PreparedInstallation, "stage" | "planId">,
  decisions: readonly Decision[],
  operation: ApprovalScope,
) =>
  Effect.gen(function* () {
    const { bases, packages, warnings } = pending;
    const { cwd } = flags;
    const config = yield* ConfigTag;
    const fs = yield* ProjectReader;
    const { resolved: root } = yield* fs.inspectPath(cwd);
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
        files: change.item.files.map(({ content, ...file }) => ({
          ...file,
          ...(content !== undefined && { hash: computeHash(content) }),
        })),
      },
      changed: change.changed,
      detached: change.detached,
      files: change.files.map(({ path, action, hash, mergeIssue }) => ({
        path,
        action,
        incoming: hash,
        issue: mergeIssue,
      })),
    }));
    return fingerprint({
      ...evidence(pending, root),
      decisions: [...decisions].sort((a, b) => a.id.localeCompare(b.id)),
      options: {
        merge: !!flags.merge,
        overwrite: !!flags.overwrite,
        portable: !!flags.portable,
        ...(flags.noInstall && { noInstall: true }),
        registry: operation.kind === "add" ? operation.registry : (flags.registry ?? null),
        components: [...(flags.components ?? [])].sort(),
        exclude: [...(flags.exclude ?? [])].sort(),
      },
      project: configIdentity(config),
      scope,
      packages,
      warnings,
    });
  });

export function removalPlanId(request: Extract<Operation, { kind: "remove" }>, pending: Removal) {
  const { result, root, snapshots } = pending.inspection;
  return fingerprint({
    ...evidence(pending, root),
    request,
    inspection: { result, root, snapshots },
  });
}

export function trackingPlanId(
  request: Extract<Operation, { kind: "track" }>,
  pending: ReadyTracking,
) {
  const { result, config, candidates } = pending;
  // The resolved Git object ID and local hashes are binding, even when a
  // different working copy would also qualify for metadata-only tracking.
  return fingerprint({
    ...evidence(pending),
    request,
    config,
    commit: result.commit,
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
