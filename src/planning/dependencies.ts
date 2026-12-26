import { Effect, Schema as S } from "effect";
import path from "node:path";
import { ValidationError } from "@/core/errors.js";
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

export const readPackageDeclarations = Effect.fnUntraced(function* (cwd: string) {
  const { reader: fs } = yield* ProjectInputs;
  const file = path.join(cwd, "package.json");
  const declared = new Map<string, string>();
  if (!(yield* fs.pathExists(file))) return declared;
  const value = yield* readProjectJson(fs, file);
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
