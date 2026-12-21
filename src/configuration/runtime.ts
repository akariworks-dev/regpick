import { Effect, Layer, Schema as S } from "effect";
import type { InstallationHistory } from "@/execution/history.js";
import { ConfigTag } from "./port.js";
import { ConfigError } from "@/core/errors.js";
import { decodeUtf8 } from "@/core/text.js";
import { configJson } from "./json.js";
import { configOptions, JsonConfigSchema } from "@/domain/configModel.js";
import { readConfig } from "./loader.js";
import { loadPlugins } from "./plugins.js";

export const configurationLayer = (cwd: string, history?: InstallationHistory) =>
  Layer.effect(
    ConfigTag,
    Effect.gen(function* () {
      if (history?.has("regpick.json"))
        return yield* new ConfigError({
          message:
            "Unsupported historical regpick.json. Select a commit with regpick.config.json or use a compatible CLI.",
        });
      // Validate Git data before evaluating project modules. Only layout comes from Git.
      const layout = history?.has("regpick.config.json")
        ? yield* history.read("regpick.config.json").pipe(
            Effect.flatMap((bytes) =>
              Effect.try(() => {
                const text = decodeUtf8(bytes);
                const { value } = configJson(text.replace(/^\uFEFF/, ""));
                return S.decodeUnknownSync(JsonConfigSchema, configOptions)(value).resolve;
              }),
            ),
            Effect.mapError(
              () =>
                new ConfigError({
                  message:
                    "Cannot read historical regpick.config.json. Check the JSON keys and settings in the selected commit.",
                }),
            ),
          )
        : undefined;
      const { config } = yield* readConfig(cwd);
      const plugins = yield* loadPlugins(config.plugins, cwd);
      return { ...config, resolve: layout ?? config.resolve, plugins };
    }),
  );
