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
  inspectPath: (file) =>
    Effect.tryPromise({
      try: () => inspectPath(file),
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
  stat: (path) =>
    Effect.tryPromise({
      try: () => fsPromises.stat(path, { bigint: true }),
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
