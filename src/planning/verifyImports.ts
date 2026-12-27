import path from "node:path";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import type { FileMutation } from "@/domain/changeSet.js";
import { isCodeImport, isModule, moduleCandidates, relativeModule } from "@/domain/localImports.js";
import { isStatePath } from "@/domain/models/state.js";
import { isGitMetadata, isProjectFile } from "@/domain/pathPolicy.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";

// Only inspect paths in this project. A host-supplied module never becomes
// managed, and neither its contents nor any missing catalog item are fetched.
export const verifyImports = (cwd: string, mutations: ReadonlyMap<string, FileMutation>) =>
  Effect.gen(function* () {
    const writes = [...mutations.values()];
    const files = writes.filter(
      ({ file, content }) => isModule(file.path) && /\b(import|from|require)\b/.test(content),
    );
    if (!files.length) return;
    const { moduleSpecifiers } = yield* Effect.promise(
      () => import("@/domain/moduleSpecifiers.js"),
    );
    const { reader: fs } = yield* ProjectInputs;
    const { resolved: root } = yield* fs.inspectPath(cwd);
    const available = new Set(writes.map(({ file }) => file.path));
    const destinations = new Set(writes.map(({ file }) => file.before.resolved));
    for (const { file, content } of files) {
      const imports = yield* Effect.try({
        try: () =>
          moduleSpecifiers(content, file.path).map(({ value }) => ({
            value,
            target: relativeModule(file.path, value) ?? file.resolveAlias?.(value),
          })),
        catch: () =>
          new ValidationError({ message: "Cannot resolve imports in " + file.path + "." }),
      });
      for (const { value, target } of imports) {
        if (
          !target ||
          !isCodeImport(target) ||
          isGitMetadata(target) ||
          isStatePath(target) ||
          // A reference to the project root resolves to its index inside the project.
          (target !== "./" && !isProjectFile(cwd, path.resolve(cwd, target)))
        )
          continue;
        const paths = moduleCandidates(target);
        if (paths.some((candidate) => available.has(candidate))) continue;
        for (const candidate of paths) {
          const info = yield* fs.inspectPath(path.resolve(cwd, candidate));
          const physical = path.relative(root, info.resolved);
          if (
            // A missing module may be in this plan under another name of
            // the same directory. Keep checking both the link and its target.
            (info.exists ? info.regular : destinations.has(info.resolved)) &&
            isProjectFile(root, info.resolved) &&
            !isGitMetadata(physical) &&
            !isStatePath(physical)
          ) {
            available.add(candidate);
            break;
          }
        }
        if (!paths.some((candidate) => available.has(candidate)))
          return yield* new ValidationError({
            message:
              "Missing local import in " +
              file.path +
              ": " +
              JSON.stringify(value) +
              ". Check registryDependencies or provide the module in the project before retrying.",
          });
      }
    }
  });
