import { computeHash } from "@/core/hash.js";
import { Effect, Schema as S } from "effect";
import path from "node:path";
import { ValidationError } from "@/core/errors.js";
import type { DependencyIssue } from "@/domain/models/resultFields.js";
import { readProjectJson } from "@/execution/fs/project.js";
import { FileSystemPort } from "@/execution/fs/port.js";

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

export type PackageManifest = {
  readonly declarations: ReadonlyMap<string, string>;
  readonly hash: string | null;
};

export const readPackageManifest = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystemPort;
    const file = path.join(cwd, "package.json");
    const declared = new Map<string, string>();
    if (!(yield* fs.pathExists(file)))
      return { declarations: declared, hash: null } satisfies PackageManifest;
    const { value, bytes } = yield* readProjectJson(fs, file);
    const data = yield* S.decodeUnknownEffect(packages)(value).pipe(
      Effect.mapError(
        () => new ValidationError({ message: `Invalid package declarations in ${file}` }),
      ),
    );
    for (const group of [data.devDependencies, data.optionalDependencies, data.dependencies])
      for (const [name, version] of Object.entries(group ?? {})) declared.set(name, version);
    return { declarations: declared, hash: computeHash(bytes) } satisfies PackageManifest;
  });
