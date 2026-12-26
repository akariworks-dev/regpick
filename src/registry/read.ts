import path from "node:path";
import { Effect } from "effect";
import { RegistryError } from "@/core/errors.js";
import { decodeUtf8 } from "@/core/text.js";
import type { RegistryFile, RegistryItem } from "@/domain/models/registry.js";
import {
  builtInRegistryType,
  localPath,
  manifestLocation,
  relativeRegistryPath,
} from "@/domain/registrySource.js";
import type { SourcePlugin } from "@/sdk/extensions.js";
import { parseManifest, readManifest } from "./manifest.js";
import type { RegistryContext } from "./port.js";
import { readSource } from "./source.js";

export type SourceOptions = {
  sources?: readonly SourcePlugin[];
  offline?: boolean;
};

function reader(source: string, sources: readonly SourcePlugin[]) {
  const plugin = sources.find((entry) => source.startsWith(entry.scheme + "://"));
  if (plugin) return { type: "source:" + plugin.name, plugin };
  const type = builtInRegistryType(source);
  if (type) return { type };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const attempt = <A>(read: () => A) => Effect.try({ try: read, catch: message });

export function registryReader(
  { fs, http, cwd }: RegistryContext,
  { sources = [], offline = false }: SourceOptions,
) {
  const read = Effect.fnUntraced(function* (source: string) {
    const selected = reader(source, sources);
    if (!selected) return yield* Effect.fail("No registry adapter found for: " + source);
    const { type, plugin } = selected;
    if (plugin) {
      const raw = yield* readSource(plugin, source, http, offline);
      return { raw, type };
    }
    const file = yield* attempt(() => manifestLocation(source));
    if (type === "http" || type === "shadcn-v4") {
      const data = yield* http.getJson(file);
      return { raw: yield* attempt(() => readManifest(data, file)), type };
    }
    const absolute = path.resolve(cwd, file);
    if (type === "directory" && !fs.existsSync(absolute))
      return yield* Effect.fail("No registry.json found in directory: " + path.dirname(file));
    const bytes = yield* fs.readFile(absolute);
    return { raw: yield* attempt(() => parseManifest(bytes, file)), type };
  });

  const content = Effect.fnUntraced(function* (source: string, type: string, file: RegistryFile) {
    if (type === "http" || type === "shadcn-v4") {
      const ref = file.url || file.path;
      if (!ref) return yield* Effect.fail("File path or URL is missing");
      const url = yield* attempt(() => new URL(ref, source));
      if (!["http:", "https:"].includes(url.protocol))
        return yield* Effect.fail("Remote registries require HTTP(S) file URLs");
      return yield* http.getText(url.href);
    }
    if (type !== "file" && type !== "directory")
      return yield* Effect.fail("Source plugins require inline file content.");
    if (!file.path) return yield* Effect.fail("File path is missing");
    const manifest = yield* attempt(() => localPath(source));
    const bytes = yield* fs.readFile(
      path.resolve(cwd, path.dirname(manifest), relativeRegistryPath(file.path)),
    );
    return yield* attempt(() => decodeUtf8(bytes));
  });

  return {
    load: (source: string) =>
      read(source).pipe(
        Effect.map(({ raw, type }) => ({ raw, meta: { type, originalSource: raw.source } })),
        Effect.mapError(
          (error) =>
            new RegistryError({ message: `Cannot load registry ${source}: ${message(error)}` }),
        ),
      ),
    loadFileContent: Effect.fnUntraced(function* (file: RegistryFile, item: RegistryItem) {
      if (typeof file.content === "string") return file.content;
      const source = item.sourceMeta.originalSource ?? "";
      const selected = reader(source, sources);
      if (!selected)
        return yield* new RegistryError({
          message: `No adapter for file: ${file.path ?? file.url}`,
        });
      return yield* content(source, selected.type, file).pipe(
        Effect.mapError(
          (error) =>
            new RegistryError({
              message: `[${selected.type}] loadFileContent failed: ${message(error)}`,
            }),
        ),
      );
    }),
  };
}
