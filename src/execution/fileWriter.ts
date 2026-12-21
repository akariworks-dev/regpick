import { Effect } from "effect";
import path from "node:path";
import { FileSystemError } from "@/core/errors.js";
import type { CheckedWrite } from "@/domain/models/plan.js";
import { FileSystemPort } from "@/execution/fs/port.js";

export const writeCheckedFiles = Effect.fnUntraced(function* (
  files: readonly CheckedWrite[],
  journalId: string,
) {
  const fs = yield* FileSystemPort;
  for (const file of files) {
    // A parent directory may have been replaced since the journal
    // was opened. Never create directories through a changed link.
    if ((yield* fs.inspectPath(file.id)).resolved !== file.id)
      return yield* new FileSystemError({
        message: `Target changed while writing: ${file.id}`,
      });
    yield* fs.ensureDir(path.dirname(file.id));
    yield* fs.writeFile(file.id, file.content, {
      expectedHash: file.expectedHash,
      journalId,
    });
  }
});
