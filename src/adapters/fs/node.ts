import { FileSystemError } from "@/core/errors.js";
import { Effect, Layer } from "effect";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { inspectPath, statIfPresent } from "./files.js";
import { ProjectReader } from "./port.js";

export const NodeFileSystemLive = Layer.succeed(ProjectReader, {
  existsSync: (path) => fs.existsSync(path),
  pathExists: (file) =>
    Effect.tryPromise({
      try: async () => Boolean(await statIfPresent(file)),
      catch: (cause) => new FileSystemError({ message: `Failed to check ${file}`, cause }),
    }),
  inspectPath: (file, purpose) =>
    Effect.tryPromise({
      try: () => inspectPath(file, purpose),
      catch: (cause) => new FileSystemError({ message: `Failed to resolve ${file}`, cause }),
    }),
  readFile: (path) =>
    Effect.tryPromise({
      try: (signal) => fsPromises.readFile(path, { signal }),
      catch: (cause) =>
        new FileSystemError({
          message: `Failed to read file: ${path}`,
          cause,
        }),
    }),
  // Inspect the same open file that supplies the bytes, even if a job
  // publishes a new file under this name while the collector is running.
  readIdentifiedFile: (path) =>
    Effect.tryPromise({
      try: async (signal) => {
        const handle = await fsPromises.open(path, "r");
        try {
          const info = await handle.stat({ bigint: true });
          if (!info.isFile()) throw new Error("Expected a regular file.");
          const bytes = await handle.readFile({ signal });
          return { dev: info.dev, ino: info.ino, bytes };
        } finally {
          await handle.close();
        }
      },
      catch: (cause) => new FileSystemError({ message: `Failed to read file: ${path}`, cause }),
    }),
  stat: (path) =>
    Effect.tryPromise({
      try: () => fsPromises.stat(path),
      catch: (cause) =>
        new FileSystemError({
          message: `Failed to stat path: ${path}`,
          cause,
        }),
    }),
  readdir: (path) =>
    Effect.tryPromise({
      try: () => fsPromises.readdir(path),
      catch: (cause) =>
        new FileSystemError({
          message: `Failed to read directory: ${path}`,
          cause,
        }),
    }),
});
