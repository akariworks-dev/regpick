import type { FileSystemError } from "@/core/errors.js";
import { Context, Effect } from "effect";

export type RemovalGuard =
  | { expectedPath: string; expectedMode: number | null }
  | { journalId: string };

export class ProjectReader extends Context.Service<
  ProjectReader,
  {
    existsSync(path: string): boolean;
    pathExists(path: string): Effect.Effect<boolean, FileSystemError>;
    inspectPath(
      path: string,
      purpose?: "recorded",
    ): Effect.Effect<
      {
        resolved: string;
        exists: boolean;
        regular: boolean;
        mode: number;
        /** A non-directory ancestor, or the directory occupying a recorded file. */
        blockedBy?: string;
      },
      FileSystemError
    >;
    readFile(path: string): Effect.Effect<string | Uint8Array, FileSystemError>;
    readIdentifiedFile(
      path: string,
    ): Effect.Effect<{ dev: bigint; ino: bigint; bytes: Uint8Array }, FileSystemError>;
    stat(
      path: string,
    ): Effect.Effect<{ isDirectory(): boolean; isFile(): boolean }, FileSystemError>;
    readdir(path: string): Effect.Effect<string[], FileSystemError>;
  }
>()("ProjectReader") {}

// Only the active write session provides these operations.
export class ProjectWriter extends Context.Service<
  ProjectWriter,
  {
    ensureDir(path: string): Effect.Effect<void, FileSystemError>;
    removeProjectFile(
      cwd: string,
      file: string,
      expectedHash: string,
      guard: RemovalGuard,
    ): Effect.Effect<void, FileSystemError>;
    writeFile(
      path: string,
      content: string | Uint8Array,
      options: { expectedHash: string | null; journalId?: string; logicalPath?: string },
    ): Effect.Effect<void, FileSystemError>;
  }
>()("ProjectWriter") {}
