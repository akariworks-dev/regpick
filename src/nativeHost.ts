// Private adapter for the Rust executable. Only the trusted project compiler
// and executable JavaScript extensions require Node. No CLI parser, planner,
// approval or writer runs here. Source bytes travel over pipes.
import { createInterface } from "node:readline";
import type { ProposedSource } from "./adapters/typescriptFiles.js";
import type { RegpickPlugin } from "./sdk/index.js";
import type { TransformInput } from "./sdk/extensions.js";

type ModuleRequest = {
  method: "config" | "plugin";
  cwd: string;
  filename: string;
  source: string;
  specifier: string;
};
type Request =
  | { method: "typecheck"; cwd: string; config: string; sources: ProposedSource[] }
  | ModuleRequest
  | { method: "resolve"; cwd: string; specifier: string }
  | { method: "modules"; cwd: string; modules: { specifier: string; file: string }[] }
  | { method: "transform"; slots: number[]; files: TransformInput[] };

class Failure extends Error {
  constructor(
    readonly code: "ConfigError" | "PluginError" | "RegistryError" | "InstallError",
    message: string,
  ) {
    super(message);
  }
}

const plugins: RegpickPlugin[] = [];
function register(plugin: RegpickPlugin) {
  const { type, name, apiVersion, version } = plugin;
  const slot = plugins.push(plugin) - 1;
  return {
    slot,
    type,
    name,
    apiVersion,
    version,
    ...(type === "source" && { scheme: plugin.scheme }),
  };
}

async function evaluate({ method, cwd, filename, source, specifier }: ModuleRequest) {
  const { readProjectModule } = await import("./configuration/module.js");
  // Rust supplies the exact module bytes recorded in its input snapshot.
  const value = await readProjectModule(cwd, filename, new AbortController().signal, {
    readModule: async () => Buffer.from(source),
  }).catch(() => {
    if (method === "config") throw new Failure("ConfigError", "Failed to load config");
    throw new Failure("PluginError", "Failed to load plugin module: " + specifier);
  });
  if (method === "config") {
    const { validateSource } = await import("./configuration/loader.js");
    try {
      const input = validateSource(value, filename);
      return {
        ...input,
        ...(input.plugins && {
          plugins: input.plugins.map((p) => (typeof p === "string" ? p : register(p))),
        }),
      };
    } catch (error) {
      throw new Failure(
        "ConfigError",
        error instanceof Error ? error.message : "Failed to load config",
      );
    }
  }
  const { RegpickPluginSchema, configOptions } = await import("./domain/configModel.js");
  const { Schema } = await import("effect");
  try {
    return register(Schema.decodeUnknownSync(RegpickPluginSchema, configOptions)(value));
  } catch {
    const { pluginMigration } = await import("./configuration/plugins.js");
    throw new Failure(
      "PluginError",
      "Invalid plugin provided from module: " +
        specifier +
        ". " +
        (pluginMigration(value) ??
          "Export the plugin directly with export default or module.exports. Check its type, version and methods."),
    );
  }
}

async function transform(slots: number[], files: TransformInput[]) {
  const result = [];
  // Project code can depend on previous files. Keep the configured order.
  for (const file of files) {
    let content = file.content;
    const changed: boolean[] = [];
    for (const slot of slots) {
      const plugin = plugins[slot];
      if (plugin.type !== "file-transform") throw new Error();
      let next;
      try {
        next = await plugin.transform({ ...file, content });
      } catch {
        throw new Failure(
          "PluginError",
          "Plugin " + plugin.name + " transform failed for " + file.path + ".",
        );
      }
      if (next !== null && typeof next !== "string")
        throw new Failure(
          "PluginError",
          "Plugin " +
            plugin.name +
            " returned an invalid result for " +
            file.path +
            ". Expected text or null.",
        );
      changed.push(next !== null && next !== content);
      if (next !== null) content = next;
    }
    result.push({ changed, content: content === file.content ? null : content });
  }
  return result;
}

async function execute(request: Request) {
  switch (request.method) {
    case "typecheck": {
      const { checkProjectTypes } = await import("./adapters/typescript.js");
      return checkProjectTypes(request.cwd, request.config, request.sources);
    }
    case "config":
    case "plugin":
      return evaluate(request);
    case "resolve": {
      const { resolveProjectModule } = await import("./configuration/module.js");
      return resolveProjectModule(request.cwd, request.specifier).catch(() => {
        throw new Failure("PluginError", "Failed to load plugin module: " + request.specifier);
      });
    }
    case "modules": {
      const { modulePathsMatch } = await import("./configuration/module.js");
      return modulePathsMatch(request.cwd, request.modules);
    }
    case "transform":
      return transform(request.slots, request.files);
  }
}

// Reserve stdout for the transport. A module's console messages can contain
// source text or paths and must never leak into a CI report.
const respond = process.stdout.write.bind(process.stdout);
process.stdout.write = (() => true) as typeof process.stdout.write;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  try {
    const value = await execute(JSON.parse(line));
    respond(JSON.stringify({ value }) + "\n");
  } catch (error) {
    const failure =
      error instanceof Failure
        ? { code: error.code, message: error.message }
        : { code: "ConfigError", message: "Project adapter failed." };
    respond(JSON.stringify({ error: failure }) + "\n");
  }
}
