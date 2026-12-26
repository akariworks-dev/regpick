import { Effect } from "effect";
import { ValidationError, type UserCancelled } from "@/core/errors.js";
import { resolveRegistrySource } from "@/domain/registrySource.js";
import type { ListIntent } from "@/domain/models/intent.js";
import type { ListResult } from "@/domain/models/results.js";
import { ConfigTag } from "@/configuration/port.js";
import { RegistryPort } from "@/registry/port.js";

export const listRegistry = Effect.fnUntraced(function* (
  intent: ListIntent,
  chooseSource?: () => Effect.Effect<string, UserCancelled>,
) {
  const registry = yield* RegistryPort;
  const config = yield* ConfigTag;
  const sources = config.registry.sources;
  const input = intent.source || Object.keys(sources)[0];
  let source = input ? resolveRegistrySource(input, sources) : undefined;
  if (!source && chooseSource) source = yield* chooseSource();
  if (!source)
    return yield* new ValidationError({
      message: "Specify a registry for list or configure a registry source.",
    });
  const manifest = yield* registry.loadManifest(source, { indexOnly: true });
  return {
    command: "list",
    status: "ok",
    source: manifest.source,
    components: manifest.items.map(({ name, type, version }) => ({
      name,
      type,
      version: version ?? null,
    })),
  } satisfies ListResult;
});
