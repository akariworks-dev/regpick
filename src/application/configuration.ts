import { Effect } from "effect";
import path from "node:path";
import { ConfigError } from "@/core/errors.js";
import type { InputSnapshot } from "@/domain/models/plan.js";
import { localConfigFile, verifyProjectInputs } from "@/configuration/sources.js";
import { ProjectWriter } from "@/adapters/fs/port.js";
import { verifyIdleSession } from "@/transactions/session.js";

type ConfigChange = {
  cwd: string;
  filePath: string;
  exists: boolean;
  expectedHash: string | null;
  content: string;
  inputs: InputSnapshot;
};

export const writeConfiguration = Effect.fnUntraced(function* (plan: ConfigChange) {
  const { cwd, filePath, exists, inputs, expectedHash, content } = plan;
  yield* verifyIdleSession(cwd);
  const root = path.dirname(filePath);
  if ((yield* localConfigFile(root)) !== (exists ? filePath : undefined))
    return yield* new ConfigError({
      message: "Config files changed during review. Retry the command.",
    });
  yield* verifyProjectInputs(root, inputs);
  yield* (yield* ProjectWriter).writeFile(filePath, content, { expectedHash });
});
