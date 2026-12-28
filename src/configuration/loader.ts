import { defu } from "defu";
import type { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { projectMutation } from "@/adapters/mutation.js";
import { ConfigError } from "@/core/errors.js";
import {
  DEFAULT_CONFIG,
  decodeConfigInput,
  RegpickConfigSchema,
  configOptions,
  type RegpickConfig,
  type RegpickConfigInput,
} from "@/domain/configModel.js";
import { decodeUtf8 } from "@/core/text.js";
import { configJson, packageSettings } from "./json.js";
import { pluginMigration } from "./plugins.js";
import { checkConfigFiles, discoverConfigFiles } from "./sources.js";
import { Context, Effect, Schema as S } from "effect";
import fs from "node:fs/promises";
import { readProjectModule } from "./module.js";
import path from "node:path";

export function validateSource(input: unknown, file: string) {
  try {
    return decodeConfigInput(input);
  } catch (cause) {
    if (input && typeof input === "object" && "plugins" in input && Array.isArray(input.plugins)) {
      for (const [index, plugin] of input.plugins.entries()) {
        const hint = pluginMigration(plugin);
        if (hint)
          throw new ConfigError({
            message: `Invalid config in ${file}, plugins[${index}]. ${hint}`,
          });
      }
    }
    throw new ConfigError({ message: `Invalid config in ${file}: ${String(cause)}` });
  }
}

async function readJsonSource(
  file: string,
  signal: AbortSignal,
  inputs?: typeof ProjectInputs.Service,
) {
  const bytes = inputs
    ? await inputs.readModule(file, signal)
    : await fs.readFile(file, { signal });
  let input: unknown;
  try {
    const text = decodeUtf8(bytes);
    input = path.basename(file) === "package.json" ? packageSettings(text) : configJson(text).value;
  } catch {
    throw new ConfigError({
      message: `Invalid config in ${file}. Use strict UTF-8 JSON with unique keys in Regpick settings.`,
    });
  }
  return input === undefined ? undefined : validateSource(input, file);
}

// Scope isolated runs to built-in defaults even if TMPDIR is inside another project.
export const defaultsOnly = Context.Reference<boolean>("regpick/config/defaultsOnly", {
  defaultValue: () => false,
});

export function readConfig(
  cwd: string,
  inputs?: typeof ProjectInputs.Service,
): Effect.Effect<{ config: RegpickConfig; configPath: string | null }, ConfigError> {
  return Effect.gen(function* () {
    if (yield* defaultsOnly) return { config: DEFAULT_CONFIG, configPath: null };
    const { config: loadedConfig, configPath } = yield* projectMutation({
      try: async (signal) => {
        const paths = await discoverConfigFiles(cwd);
        // Reject ambiguous or retired names before executing any project code.
        checkConfigFiles(paths);
        inputs?.discovered(paths);
        const layers: RegpickConfigInput[] = [];
        let configPath: string | null = null;
        for (const file of paths) {
          signal.throwIfAborted();
          const layer =
            path.extname(file) === ".json"
              ? await readJsonSource(file, signal, inputs)
              : validateSource(
                  await readProjectModule(path.dirname(file), file, signal, inputs),
                  file,
                );
          if (layer === undefined) continue;
          configPath ??= file;
          layers.push(layer);
        }
        const [first, ...rest] = layers;
        return {
          config: first ? defu(first, ...rest, DEFAULT_CONFIG) : DEFAULT_CONFIG,
          configPath,
        };
      },
      catch: (e) =>
        e instanceof ConfigError
          ? e
          : new ConfigError({ message: "Failed to load config", cause: e }),
    });

    const validConfig = yield* S.decodeUnknownEffect(
      RegpickConfigSchema,
      configOptions,
    )(loadedConfig).pipe(
      Effect.mapError(
        (e) => new ConfigError({ message: `Config validation failed: ${e.message}` }),
      ),
    );

    return { config: validConfig, configPath };
  });
}
