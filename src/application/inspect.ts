import { Effect } from "effect";
import path from "node:path";
import type { AppError } from "@/core/errors.js";
import { installedGraph } from "@/domain/registryGraph.js";
import { fileStatus } from "@/engine/files.js";
import { planPackageResources } from "@/engine/resourcePlan.js";
import type { InspectionResult } from "@/domain/models/inspection.js";
import { fullProposal, JOURNAL_NAME, PROJECT_LOCK } from "@/domain/models/state.js";
import { baseHistory } from "@/adapters/history.js";
import {
  makeBaseReader,
  inspectBases,
  summarizeBases,
  unreferencedBases,
} from "@/planning/bases.js";
import { InputLayer } from "@/adapters/fs/snapshot.js";
import { ProjectReader } from "@/adapters/fs/port.js";
import { readProjectState } from "@/adapters/lockfile/reader.js";
import { readPackageDeclarations } from "@/planning/dependencies.js";
import { prepareResources } from "@/planning/resources.js";
import { inspectTargets } from "@/adapters/fs/targets.js";

export const inspectProject = (
  cwd: string,
  command: "status" | "doctor",
  readExternalAccess: Effect.Effect<boolean, AppError>,
  bases = false,
) =>
  Effect.gen(function* () {
    // A project-local inspection needs no executable configuration or plugin modules.
    const readBase = yield* makeBaseReader(cwd);
    const allowOutside = yield* Effect.cached(readExternalAccess);
    const fs = yield* ProjectReader;
    const { value: state, hash } = yield* readProjectState(cwd);
    const revision =
      command === "doctor" && bases ? { history: yield* baseHistory(cwd) } : undefined;
    const result: InspectionResult = {
      command,
      status: "ok",
      components: [],
      issues: [],
      warnings: [],
    };
    const { issues } = result;
    for (const file of [PROJECT_LOCK, JOURNAL_NAME]) {
      if (yield* fs.pathExists(path.join(cwd, file)))
        issues.push({ code: "pending_operation", path: file });
    }
    const proposal = fullProposal(state);
    const {
      resources,
      documents,
      conflicts: parents,
    } = yield* prepareResources(cwd, proposal, "inspect");
    for (const doc of documents)
      for (const change of doc.changes) {
        const { path, owners, action } = change;
        if (action !== "keep_modified") continue;
        if ("pointer" in change)
          issues.push({ code: "json_property_drift", path, pointer: change.pointer, owners });
        else
          issues.push({
            code: "css_variable_drift",
            path,
            selector: change.selector,
            name: change.name,
            owners,
          });
      }
    const { snapshots, blocked } = yield* inspectTargets(
      cwd,
      Object.values(state.components).flatMap((record) => record.files.map((file) => file.path)),
      allowOutside,
      "recorded",
    );
    for (const record of Object.values(state.components)) {
      const component = { name: record.name, source: record.source ?? null };
      if (!record.source) issues.push({ code: "missing_source", component });
      const files: InspectionResult["components"][number]["files"] = [];
      const report =
        command === "doctor" && (revision || record.portableBases)
          ? yield* inspectBases(readBase, record, true, revision)
          : undefined;
      for (const [index, file] of record.files.entries()) {
        const blocker = blocked.get(file.path);
        const parent = parents.get(file.path);
        const status = blocker ? "blocked" : fileStatus(file.hash, snapshots.get(file.path)!.hash);
        if (blocker || (parent && !blocked.has(parent))) {
          const blockingPath = blocker ?? parent!;
          issues.push({
            code: "path_conflict",
            component,
            path: file.path,
            blockingPath,
            reason: !blocker
              ? "tracked_parent"
              : path.resolve(cwd, blocker) === path.resolve(cwd, file.path)
                ? "directory"
                : "parent_file",
          });
        }
        if (status === "missing" || status === "unknown")
          issues.push({
            code: status === "missing" ? "missing_file" : "unknown_hash",
            component,
            path: file.path,
          });
        if (command === "doctor" && record.portableBases && file.hash) {
          const state = report?.files?.[index].status;
          if (state !== "verified")
            issues.push({
              code: state === "missing" ? "missing_portable_base" : "invalid_portable_base",
              component,
              path: file.path,
            });
        }
        files.push({ path: file.path, status });
      }
      for (const file of record.skippedPaths ?? []) files.push({ path: file, status: "skipped" });
      result.components.push({
        ...component,
        version: record.version ?? null,
        files,
        ...(revision && report && { mergeBases: report }),
      });
    }
    if (command === "doctor") {
      const graph = installedGraph(cwd, proposal);
      for (const issue of graph.missing)
        issues.push({ code: "missing_registry_dependency", ...issue });
      for (const issue of graph.cycles) issues.push({ code: "dependency_cycle", ...issue });
      const { packages, conflicts, unverified } = planPackageResources(
        resources.packages,
        yield* readPackageDeclarations(cwd).pipe(Effect.provide(InputLayer)),
      );
      for (const issue of conflicts) issues.push({ code: "dependency_conflict", ...issue });
      result.warnings.push(...unverified);
      for (const spec of [...packages.dependencies, ...packages.devDependencies])
        issues.push({ code: "missing_package", spec });
    }
    const report: InspectionResult = {
      ...result,
      ...(issues.length && { status: "issues_found" as const }),
      ...(revision && {
        mergeBases: yield* summarizeBases(result.components, revision.history, hash),
      }),
    };
    // Only the human CLI runs this optional inventory. Keep the public
    // inspection result and the work done by JSON and SDK clients unchanged.
    const inventory =
      revision && !issues.some((issue) => issue.code === "pending_operation")
        ? unreferencedBases(cwd, state, revision.history)
        : Effect.succeed(undefined);
    return { result: report, inventory };
  });
