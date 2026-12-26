import { configurationLayer } from "@/configuration/runtime.js";
import { shadcnIntegration } from "@/integrations/shadcn/index.js";
import { Effect, Layer } from "effect";
import type { RegistryFlags } from "@/domain/models/intent.js";
import type { InstallationHistory } from "@/adapters/history.js";
import { openProjectCache } from "@/adapters/cacheEffect.js";
import { InputLayer, ProjectInputs } from "@/adapters/fs/snapshot.js";
import { createFetchHttp } from "@/adapters/http/fetch.js";
import { ConfigTag } from "@/configuration/port.js";
import { projectFiles } from "@/adapters/fs/project.js";
import { RegistryPort } from "@/registry/port.js";
import { createRegistryService } from "@/registry/service.js";

export function registryLayer(
  { cwd, cache, offline }: RegistryFlags,
  history?: InstallationHistory,
) {
  const settings = configurationLayer(cwd, history);
  return Layer.effect(
    RegistryPort,
    Effect.gen(function* () {
      const http = createFetchHttp(
        cache || offline ? { cache: yield* openProjectCache(cwd), offline } : undefined,
      );
      const { reader: fs } = yield* ProjectInputs;
      const config = yield* ConfigTag;
      const files = projectFiles(cwd, fs);
      return createRegistryService(
        { cwd, http, fs: history ? history.overlay(files) : files },
        {
          offline,
          sources: config.plugins.filter((plugin) => plugin.type === "source"),
          historical: !!history,
          integrations: [shadcnIntegration],
          definitions: config.plugins.filter((plugin) => plugin.type === "resource"),
        },
      );
    }),
  ).pipe(Layer.provideMerge(settings), Layer.provideMerge(InputLayer));
}
