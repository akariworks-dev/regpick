import { mkdir, rmdir } from "node:fs/promises";
import path from "node:path";
import { Effect, Exit } from "effect";
import { FileSystemError, ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import { mutations } from "./fs/writer.js";
import { ProjectReader } from "./fs/port.js";

export const prepareStarter = (cwd: string, name: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* ProjectReader;
    const parent = yield* fs.inspectPath(cwd);
    if (!parent.exists || !(yield* fs.stat(parent.resolved)).isDirectory())
      return yield* new ValidationError({
        message: "Choose an existing parent directory with --cwd.",
      });
    const root = parent.resolved;
    const directory = path.resolve(root, name);
    if (
      path.dirname(directory) !== root ||
      Object.keys(files).some((key) => path.dirname(path.resolve(directory, key)) !== directory)
    )
      return yield* new ValidationError({ message: "Invalid starter path." });
    if (yield* fs.pathExists(directory))
      return yield* new ValidationError({ message: "Destination already exists: " + directory });
    // Exclusive mkdir rejects destinations created during confirmation. Once it
    // succeeds, interruption must run cleanup even before the first write.
    const write = Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          await mkdir(directory);
          return new Map<string, string>();
        },
        catch: () =>
          new FileSystemError({
            message: "Cannot create " + directory + ". Choose a new directory.",
          }),
      }),
      (created) =>
        Effect.gen(function* () {
          for (const [key, content] of Object.entries(files)) {
            const file = path.join(directory, key);
            // Defer cancellation only until this file has rollback evidence.
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                yield* mutations.writeFile(file, content, { expectedHash: null });
                created.set(file, computeHash(content));
              }),
            );
          }
        }),
      (created, exit) =>
        Effect.gen(function* () {
          if (Exit.isSuccess(exit)) return;
          // Only roll back our own unchanged files. Never recursively delete a project.
          for (const [file, hash] of created)
            yield* mutations
              .removeProjectFile(directory, file, hash, {
                expectedPath: file,
                expectedMode: null,
              })
              .pipe(Effect.ignore);
          yield* Effect.tryPromise(() => rmdir(directory)).pipe(Effect.ignore);
        }),
    );
    return { directory, write };
  });
