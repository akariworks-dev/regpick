import { Effect, Schema as S } from "effect";
import type { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { readProjectModule } from "./module.js";
import { projectMutation } from "@/adapters/mutation.js";
import { PluginError } from "@/core/errors.js";
import {
  configOptions,
  RegpickPluginSchema,
  reservedManagers,
  validPlugin,
} from "@/domain/configModel.js";
import type { RegpickPlugin } from "@/sdk/index.js";

export function pluginMigration(value: unknown) {
  if (!value || typeof value !== "object" || !("type" in value)) return;
  switch (value.type) {
    case "transform":
      return "The transform hook was removed. Use defineTransform with { content, path, component }.";
    case "registry-adapter":
      return "External registry-adapter hooks were removed. Use defineSource with inline file content.";
    case "path-resolver":
      return "The path-resolver hook was removed. Use file.target or resolve.targets.";
    case "package-manager":
      if (validPlugin(value)) return;
      if ("name" in value && typeof value.name === "string" && reservedManagers.has(value.name))
        return "Choose a custom package manager name. auto, npm, pnpm, yarn and bun are reserved.";
      return "Package managers require apiVersion 1, name, version, detect and buildInstallCommands. Remove lockfiles and check them in detect.";
  }
}

const decodePlugin = S.decodeUnknownEffect(RegpickPluginSchema, configOptions);

const loadPlugin = Effect.fnUntraced(function* (
  cwd: string,
  specifier: string,
  inputs?: typeof ProjectInputs.Service,
) {
  const value = yield* projectMutation({
    try: (signal) => readProjectModule(cwd, specifier, signal, inputs),
    catch: (cause) =>
      new PluginError({ message: `Failed to load plugin module: ${specifier}`, cause }),
  });
  return yield* decodePlugin(value).pipe(
    Effect.mapError(
      (cause) =>
        new PluginError({
          message: `Invalid plugin provided from module: ${specifier}. ${pluginMigration(value) ?? "Export the plugin directly with export default or module.exports. Check its type, version and methods."}`,
          cause,
        }),
    ),
  );
});

export const loadPlugins = Effect.fnUntraced(function* (
  configured: readonly (string | RegpickPlugin)[],
  cwd: string,
  inputs?: typeof ProjectInputs.Service,
) {
  const schemes = new Set<string>();
  const names = new Set<string>();
  const plugins: RegpickPlugin[] = [];
  // Evaluating a module runs project code. Validate each entry before starting the next.
  for (const entry of configured) {
    const plugin = typeof entry === "string" ? yield* loadPlugin(cwd, entry, inputs) : entry;
    if (plugin.type === "source") {
      if (schemes.has(plugin.scheme))
        return yield* new PluginError({ message: `Duplicate source scheme: ${plugin.scheme}` });
      schemes.add(plugin.scheme);
    }
    if (names.has(plugin.name))
      return yield* new PluginError({ message: `Duplicate extension: ${plugin.name}` });
    names.add(plugin.name);
    plugins.push(plugin);
  }
  return plugins;
});
