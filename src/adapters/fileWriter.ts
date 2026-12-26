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
    // A parent directory may have been replaced since the journal
    // was opened. Never create directories through a changed link.
    if ((yield* fs.inspectPath(file.id)).resolved !== file.id)
      return yield* new FileSystemError({
        message: `Target changed while writing: ${file.id}`,
      });
    yield* checkRevision;
    yield* writer.ensureDir(path.dirname(file.id));
    yield* writer.writeFile(file.id, file.content, {
      expectedHash: file.expectedHash,
      journalId,
    });
  }
});
