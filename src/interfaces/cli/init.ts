import { writeConfiguration } from "@/application/configuration.js";
import { Effect } from "effect";
import path from "node:path";
import type { InitIntent } from "@/domain/models/intent.js";
import { prepareInit } from "@/configuration/init.js";
import { PromptPort } from "@/interfaces/prompt/port.js";

export const initWorkflow = Effect.fnUntraced(function* ({ flags }: InitIntent) {
  const prompt = yield* PromptPort;
  const target = yield* prepareInit(flags.cwd);
  const fileName = path.basename(target.filePath);
  const approved =
    !target.exists ||
    flags.force ||
    (!flags.yes &&
      prompt.interactive &&
      (yield* prompt
        .confirm({
          message: `File ${fileName} already exists. Overwrite?`,
          initialValue: false,
        })
        .pipe(Effect.catch(() => Effect.succeed(false)))));

  if (!approved) return yield* prompt.info(`Skipped overwriting ${fileName}`);
  yield* writeConfiguration(target);
  yield* prompt.success(`Successfully initialized ${fileName}`);
});
