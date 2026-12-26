import { Effect, FiberSet } from "effect";
import type { RegistryContext } from "./port.js";
import type { SourceContext, SourcePlugin } from "@/sdk/extensions.js";
import { parseManifest } from "./manifest.js";

// Only the public SourceContext callback needs an Effect-to-Promise bridge.
// A plugin can return early or race several reads. Close outstanding requests
// on every exit and prevent a retained callback from starting new fibers.
export const readSource = (
  plugin: SourcePlugin,
  locator: string,
  http: RegistryContext["http"],
  offline: boolean,
) =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntimePromise();
    return yield* Effect.tryPromise({
      try: (signal) =>
        loadSource(plugin, locator, {
          offline,
          signal,
          getText: (url) => {
            const request = run(http.getText(url));
            // Closing the scope rejects even a read the plugin abandoned.
            // Observe it here and keep the original rejection for callers.
            void request.catch(() => undefined);
            return request;
          },
        }),
      catch: (cause) => (cause instanceof Error ? cause.message : "Cannot load registry."),
    });
  }).pipe(Effect.scoped);

// Keep the format boundary on the host. A source cannot ask the host to
// follow extra paths or URLs from untrusted manifest data.
export async function loadSource(plugin: SourcePlugin, locator: string, context: SourceContext) {
  let data;
  try {
    data = await plugin.load(locator, context);
  } catch {
    throw new Error(`Source plugin ${plugin.name} failed to load the manifest.`);
  }
  if (typeof data !== "string" && !(data instanceof Uint8Array))
    throw new Error(`Source plugin ${plugin.name} must return text or bytes.`);
  let result;
  try {
    result = parseManifest(data, locator);
  } catch {
    // JSON syntax errors can include excerpts from a private response.
    throw new Error(`Source plugin ${plugin.name} must return a valid UTF-8 JSON manifest.`);
  }
  for (const item of result.items) {
    if (
      !item ||
      typeof item !== "object" ||
      !("files" in item) ||
      !Array.isArray(item.files) ||
      item.files.some(
        (file) =>
          !file || typeof file !== "object" || typeof file.content !== "string" || "url" in file,
      )
    )
      throw new Error(`Source plugin ${plugin.name} requires inline items and file content.`);
  }
  return result;
}
