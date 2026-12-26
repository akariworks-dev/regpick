import { Effect } from "effect";
import fsPromises from "node:fs/promises";
import { projectMutation } from "@/adapters/mutation.js";
import { FileSystemError } from "@/core/errors.js";
import { removeProjectFile } from "./removal.js";
import { writeAtomic } from "./files.js";
import { ProjectWriter } from "./port.js";

// Creating a starter owns an exclusive new directory. Existing projects
// only receive the guarded methods installed by withWriteSession.
export const mutations = ProjectWriter.of({
  removeProjectFile: (cwd, file, expectedHash, guard) =>
    projectMutation({
      try: () => removeProjectFile(cwd, file, expectedHash, guard),
      catch: (cause) =>
        new FileSystemError({
          message: `Failed to remove ${file}${cause instanceof Error ? ". " + cause.message : ""}`,
          cause,
        }),
    }),
  ensureDir: (path) =>
    projectMutation({
      try: () => fsPromises.mkdir(path, { recursive: true }),
      catch: (cause) =>
        new FileSystemError({
          message: `Failed to ensure directory: ${path}`,
          cause,
        }),
    }),
  writeFile: (path, content, options) =>
    projectMutation({
      try: () => writeAtomic(path, content, options),
      catch: (cause) =>
        new FileSystemError({
          message: `Failed to write file: ${path}`,
          cause,
        }),
    }),
});

export function guardedWriter(verify: Effect.Effect<void, FileSystemError>) {
  return ProjectWriter.of({
    ensureDir: (dir) => verify.pipe(Effect.andThen(mutations.ensureDir(dir))),
    writeFile: (...args) => verify.pipe(Effect.andThen(mutations.writeFile(...args))),
    removeProjectFile: (...args) =>
      verify.pipe(Effect.andThen(mutations.removeProjectFile(...args))),
  });
}
