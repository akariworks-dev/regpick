// Private adapter for the Rust executable. Only the trusted project compiler
// and executable JavaScript extensions require Node. No CLI parser, planner,
// approval or writer runs here. Source bytes travel over pipes.
import { createInterface } from "node:readline";
import type { ProposedSource } from "./adapters/typescriptFiles.js";
import type { RegpickPlugin } from "./sdk/index.js";
import type { ResourceInput, TransformInput } from "./sdk/extensions.js";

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
  | { method: "source"; slot: number; locator: string; offline: boolean }
  | { method: "resources"; slot: number; input: ResourceInput; index: number }
  | { method: "detect"; slots: number[]; cwd: string; writes: string[] }
  | { method: "commands"; slot: number; dependencies: string[]; devDependencies: string[] }
  | { method: "transform"; slots: number[]; files: TransformInput[] };

class Failure extends Error {
  constructor(
    readonly code: "ConfigError" | "PluginError" | "RegistryError" | "InstallError",
    message: string,
  ) {
    super(message);
  }
}

const operation = new AbortController();
const interrupt = () => operation.abort();
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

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
  const value = await readProjectModule(cwd, filename, operation.signal, {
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

// Source callbacks use Rust's HTTP/cache policy. Multiple concurrent
// getText calls have distinct replies and expire with their load invocation.
type FetchReply = { reply: number; text: string | null };
let counter = 0;
const pending = new Map<number, (value: string | null) => void>();
async function source(slot: number, locator: string, offline: boolean) {
  const plugin = plugins[slot];
  if (plugin.type !== "source") throw new Error();
  const controller = new AbortController();
  const signal = AbortSignal.any([operation.signal, controller.signal]);
  const prefix = "Source plugin " + plugin.name;
  const getText = (url: string) => {
    const task = new Promise<string>((resolve, reject) => {
      if (signal.aborted || typeof url !== "string") return reject(new Error("Invalid request."));
      const request = ++counter;
      pending.set(request, (value) =>
        value === null ? reject(new Error("Cannot read URL.")) : resolve(value),
      );
      respond(JSON.stringify({ request, url }) + "\n");
    });
    void task.catch(() => undefined);
    return task;
  };
  let result;
  try {
    result = await plugin.load(locator, { getText, offline, signal });
  } catch {
    throw new Failure("RegistryError", prefix + " failed to load the manifest.");
  } finally {
    controller.abort();
    for (const settle of pending.values()) settle(null);
    pending.clear();
  }
  if (typeof result === "string") return result;
  if (!(result instanceof Uint8Array))
    throw new Failure("RegistryError", prefix + " must return text or bytes.");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result);
  } catch {
    throw new Failure("RegistryError", prefix + " must return a valid UTF-8 JSON manifest.");
  }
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
    case "source":
      return source(request.slot, request.locator, request.offline);
    case "resources": {
      const plugin = plugins[request.slot];
      if (plugin.type !== "resource") throw new Error();
      const location = request.input.component + " resources[" + request.index + "]";
      let claims;
      try {
        claims = await plugin.resolve(request.input);
      } catch {
        throw new Failure(
          "RegistryError",
          "Resource definition " + plugin.name + " failed for " + location + ". Check its value.",
        );
      }
      const { decodeResourceClaims } = await import("./registry/resources.js");
      try {
        return decodeResourceClaims(claims);
      } catch {
        throw new Failure(
          "RegistryError",
          "Resource " +
            plugin.name +
            " in " +
            location +
            " must resolve to valid JSON properties or CSS variables.",
        );
      }
    }
    case "detect": {
      const { existsSync } = await import("node:fs");
      const { resolve } = await import("node:path");
      const writes = new Set(request.writes);
      const probes: [string, boolean][] = [];
      for (const slot of request.slots) {
        const plugin = plugins[slot];
        if (plugin.type !== "package-manager") throw new Error();
        try {
          const detected = await plugin.detect(request.cwd, {
            existsSync(file) {
              const path = resolve(file);
              const found = existsSync(path);
              probes.push([path, found]);
              return found || writes.has(path);
            },
          });
          if (typeof detected !== "boolean") throw new Error();
          if (detected) return { slot, probes };
        } catch {
          throw new Failure("PluginError", "Failed to detect package manager " + plugin.name);
        }
      }
      return { slot: null, probes };
    }
    case "commands": {
      const plugin = plugins[request.slot];
      if (plugin.type !== "package-manager") throw new Error();
      try {
        const commands = plugin.buildInstallCommands(request.dependencies, request.devDependencies);
        if (!Array.isArray(commands)) throw new Error();
        return commands.map(({ command, args }) => ({ command, args }));
      } catch {
        throw new Failure(
          "InstallError",
          "Cannot prepare installation commands for " + plugin.name,
        );
      }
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
async function handle(line: string) {
  try {
    const request: Request | FetchReply | { cancel: true } = JSON.parse(line);
    if ("cancel" in request) {
      interrupt();
      return;
    }
    if ("reply" in request) {
      const respondToFetch = pending.get(request.reply);
      pending.delete(request.reply);
      respondToFetch?.(request.text);
      return;
    }
    operation.signal.throwIfAborted();
    const value = await execute(request);
    operation.signal.throwIfAborted();
    respond(JSON.stringify({ value }) + "\n");
  } catch (error) {
    const failure = operation.signal.aborted
      ? { code: "UserCancelled", message: "Operation cancelled." }
      : error instanceof Failure
        ? { code: error.code, message: error.message }
        : { code: "ConfigError", message: "Project adapter failed." };
    respond(JSON.stringify({ error: failure }) + "\n");
  }
}

lines.on("line", (line) => {
  void handle(line);
});
