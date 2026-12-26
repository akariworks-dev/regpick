import { Effect } from "effect";
import type { FileChange } from "@/domain/changeSet.js";
import { readSnapshot } from "@/adapters/fs/targets.js";

export const readPlannedFile = (file: Pick<FileChange, "id" | "path" | "before">) =>
  Effect.map(
    readSnapshot(
      file.id,
      file.before,
      `Target changed while planning: ${file.path}. Retry the command.`,
    ),
    (bytes) => (typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8")),
  );

export const fileDiff = (file: Pick<FileChange, "id" | "path" | "before" | "content">) =>
  Effect.gen(function* () {
    const local = yield* readPlannedFile(file);
    const { createTwoFilesPatch } = yield* Effect.promise(() => import("diff"));
    return (
      createTwoFilesPatch(
        file.before.hash !== null ? "a/" + file.path : "/dev/null",
        "b/" + file.path,
        local,
        file.content,
        undefined,
        undefined,
        { timeout: 1000, context: 3 },
      ) ?? null
    );
  });
