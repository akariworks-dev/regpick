import { Effect } from "effect";
import path from "node:path";
import { FileSystemError } from "@/core/errors.js";
import type { CheckedWrite } from "@/domain/models/plan.js";
import { ProjectReader, ProjectWriter } from "@/adapters/fs/port.js";

export const writeCheckedFiles = Effect.fnUntraced(function* (
  files: readonly CheckedWrite[],
  journalId: string,
  checkRevision: Effect.Effect<void, FileSystemError>,
) {
  const fs = yield* ProjectReader;
  const writer = yield* ProjectWriter;
  for (const file of files) {
    yield* checkRevision;
    // Keep the approved physical destination for the journal and the write.
    // Re-resolve the user's path after earlier writes and before making directories.
    const target = yield* fs.inspectPath(file.id);
    if (target.resolved !== file.resolved || (target.exists && !target.regular))
      return yield* new FileSystemError({
        message: `Target changed while writing: ${file.id}`,
      });
    yield* writer.ensureDir(path.dirname(file.resolved));
    yield* writer.writeFile(file.resolved, file.content, {
      expectedHash: file.expectedHash,
      logicalPath: file.id,
      journalId,
    });
  }
});
