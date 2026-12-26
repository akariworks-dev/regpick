import { Effect } from "effect";
import type { AddIntent } from "@/domain/models/index.js";
import { PromptPort } from "@/interfaces/prompt/port.js";
import { sourceWrites } from "@/engine/operationPlan.js";
import { planAdd } from "@/planning/add.js";
import { conflictChoices } from "./conflicts.js";

export const planCliAdd = (intent: AddIntent) =>
  Effect.gen(function* () {
    const prompt = yield* PromptPort;
    const interactive = prompt.interactive && !intent.flags.yes && !intent.flags.dryRun;
    const pending = yield* planAdd(
      intent,
      (items) => prompt.selectItems(items, intent),
      interactive ? conflictChoices("add", true) : undefined,
    );
    if (!interactive || "reason" in pending) return pending;
    const paths = sourceWrites(pending.targets).map((target) => target.path);
    if (paths.length) {
      if (intent.flags.autoBase)
        yield* prompt.info(
          "Regpick will save private originals in your user cache for future merges. Cancel and use --no-save-base to opt out.",
        );
      yield* prompt.confirmInstall(paths);
    }
    return pending;
  });
