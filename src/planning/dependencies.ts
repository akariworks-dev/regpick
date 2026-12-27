import { Effect, Schema as S } from "effect";
import path from "node:path";
import { ValidationError } from "@/core/errors.js";
import { parseJsonText } from "@/core/text.js";
import type { PackageSelection } from "@/domain/dependencies.js";
import type { FileMutation } from "@/domain/changeSet.js";
import type { ResourceIndex } from "@/domain/resources.js";
import type { Deletion } from "@/engine/operationPlan.js";
import { planPackageResources } from "@/engine/resourcePlan.js";
import type { DependencyIssue } from "@/domain/models/resultFields.js";
import { readProjectJson } from "@/adapters/fs/project.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";

const declarations = S.optional(S.Record(S.String, S.String));
const packages = S.Struct({
  dependencies: declarations,
  devDependencies: declarations,
  optionalDependencies: declarations,
});

export function describeDependency(issue: DependencyIssue) {
  const reason = {
    incompatible: "No compatible version found",
    ambiguous: "Cannot combine package manager specifications",
    unverified: "Cannot verify package manager specification",
  }[issue.reason];
  const lines = [`${reason} for ${issue.package}:`];
  if (issue.declared !== undefined) lines.push(`  Project: ${issue.declared}`);
  for (const { component, version, source } of issue.requirements)
    lines.push(`  ${component}: ${version ?? "*"}${source ? ` (${source})` : ""}`);
  lines.push(
    {
      incompatible:
        "  Review the ranges in package.json and each component. Choose compatible releases or omit the affected components.",
      ambiguous:
        "  Align the package specifications across components or select compatible releases.",
      unverified:
        "  Check the existing declaration with your package manager before relying on it.",
    }[issue.reason],
  );
  return lines.join("\n");
}

const decodeDeclarations = Effect.fnUntraced(function* (value: unknown, file: string) {
  const declared = new Map<string, string>();
  const data = yield* S.decodeUnknownEffect(packages)(value).pipe(
    Effect.mapError(
      () => new ValidationError({ message: `Invalid package declarations in ${file}` }),
    ),
  );
  // Runtime declarations take priority over development ones. npm lets an
  // optional dependency override the same name in dependencies.
  for (const group of [data.devDependencies, data.dependencies, data.optionalDependencies])
    for (const [name, version] of Object.entries(group ?? {})) declared.set(name, version);
  return declared;
});

const readManifest = Effect.fnUntraced(function* (cwd: string) {
  const { reader: fs } = yield* ProjectInputs;
  const file = path.join(cwd, "package.json");
  const { exists, resolved } = yield* fs.inspectPath(file);
  const declarations = exists
    ? yield* decodeDeclarations(yield* readProjectJson(fs, file), file)
    : new Map<string, string>();
  return { resolved, declarations };
});

export const readPackageDeclarations = (cwd: string) =>
  Effect.map(readManifest(cwd), ({ declarations }) => declarations);

function removedRequirements(missing: string[]) {
  return new ValidationError({
    message: `The planned change to package.json removes declarations still required by installed components: ${missing.join(", ")}. Keep these declarations or review the affected components together.`,
  });
}

// Keep the original declarations for the writer's input check. Commands
// and conflicts use the exact bytes that will be on disk after file edits.
export const projectPackages = Effect.fnUntraced(function* (
  cwd: string,
  resources: ResourceIndex["packages"],
  selection: PackageSelection,
  mutations: ReadonlyMap<string, FileMutation>,
) {
  const { resolved, declarations } = yield* readManifest(cwd);
  let effective = declarations;
  for (const { file, content } of mutations.values()) {
    if (file.before.resolved !== resolved) continue;
    const value = yield* Effect.try({
      try: () => parseJsonText(content),
      catch: () =>
        new ValidationError({ message: "Expected valid JSON in the planned package.json." }),
    });
    effective = yield* decodeDeclarations(value, "the planned package.json");
    break;
  }
  const plan = planPackageResources(resources, effective, {
    ...selection,
    previous: effective === declarations ? undefined : declarations,
  });
  if (plan.missing.length) return yield* removedRequirements(plan.missing);
  return { declarations, ...plan };
});

// A manifest can itself be an owned file. Deleting its last file owner
// must not strand packages required by components that stay installed.
export const checkManifestRemoval = Effect.fnUntraced(function* (
  cwd: string,
  resources: ResourceIndex["packages"],
  deletions: readonly Deletion[],
) {
  if (!deletions.length || !resources.size) return;
  const { reader: fs } = yield* ProjectInputs;
  const file = path.join(cwd, "package.json");
  const { resolved } = yield* fs.inspectPath(file);
  if (!deletions.some((d) => d.resolved === resolved)) return;
  const previous = yield* decodeDeclarations(yield* readProjectJson(fs, file), file);
  const { missing } = planPackageResources(resources, new Map(), {
    previous,
    check: [],
    install: [],
  });
  if (missing.length) return yield* removedRequirements(missing);
});
