import path from "node:path";

import type { RegistryFile, RegistryItem, ResolvedRegpickConfig } from "@/domain/models/index.js";

import { ValidationError } from "@/core/errors.js";

function normalizeSlashes(relativePath: string): string {
  return relativePath.replace(/\\/g, "/");
}

export function isGitMetadata(relative: string): boolean {
  return /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(relative);
}

export function isProjectFile(projectRoot: string, file: string): boolean {
  return isProjectRelativePath(path.relative(projectRoot, file));
}

// Use physical destinations and whole path segments. Siblings share the
// same already checked ancestors, even across different registries.
export function directoryConflict(
  files: ReadonlySet<string>,
  report?: (file: string, parent: string) => void,
) {
  const directories = new Set<string>();
  for (const file of files) {
    let parent = path.dirname(file);
    while (!directories.has(parent)) {
      const next = path.dirname(parent);
      if (next === parent) break;
      if (files.has(parent)) {
        if (report) {
          report(file, parent);
          break;
        }
        return new ValidationError({
          message: `A file is also required as a directory: ${parent}`,
        });
      }
      if (!report) directories.add(parent);
      parent = next;
    }
  }
}

// Only pass the normalized result of path.relative, never a raw registry path.
export function isProjectRelativePath(relative: string): boolean {
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function resolveOutputPathFromPolicy(
  item: RegistryItem,
  file: RegistryFile,
  cwd: string,
  config: ResolvedRegpickConfig,
) {
  const typeKey = file.type || item.type || "registry:file";
  const targets = config.resolve.targets;
  const mappedBase = Object.hasOwn(targets, typeKey) ? targets[typeKey] : undefined;
  const preferManifestTarget = config.registry.preferManifestTarget;

  let relativeTarget: string;
  if (file.target && (preferManifestTarget || !mappedBase)) {
    relativeTarget = file.target;
  } else {
    // win32.basename handles both separators. Never let a source directory
    // become part of the destination when mapping a type to a directory.
    const name = path.win32.basename(file.path || `${item.name}.txt`);
    if (!name || name === "." || name === "..")
      return new ValidationError({
        message: `Missing output filename for ${item.name}. Provide a file target.`,
      });
    relativeTarget = path.join(mappedBase || "src", name);
  }

  const absoluteTarget = path.resolve(cwd, normalizeSlashes(relativeTarget));
  const relative = path.relative(cwd, absoluteTarget);
  if (!config.install.allowOutsideProject && !isProjectRelativePath(relative)) {
    return new ValidationError({ message: `Refusing to write outside project: ${absoluteTarget}` });
  }

  return { absoluteTarget, relativeTarget: normalizeSlashes(relative) };
}
