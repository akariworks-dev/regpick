//! The test harness owns JS callbacks, fixtures and repeated invocation.
//! Rust validates the same descriptors, source items and claims as the CLI.
import { isDeepStrictEqual } from "node:util";
import { data, describe, sourceText } from "../../src/configuration/descriptor.js";
import type {
  FileTransform,
  TransformInput,
  ResourceDefinition,
  ResourceInput,
  ResourceClaim,
  ResourceTestCase,
  SourcePlugin,
  SourceFixture,
} from "../../src/sdk/extensions.js";
import { call } from "./sync.js";

type Extension = FileTransform | ResourceDefinition | SourcePlugin;

async function repeat<T>(
  kind: Extension["type"],
  plugin: Extension,
  input: unknown,
  run: () => Promise<T>,
) {
  let payload: unknown;
  try {
    payload = data(input);
  } catch {
    payload = null;
  }
  call("plugin", { method: "prepare", kind, plugin: describe(plugin, 0), input: payload });
  // Each response is a copy. Subsequent plugin calls may mutate the original.
  const first = await run();
  if (!isDeepStrictEqual(first, await run()))
    throw new Error("Non-deterministic " + kind + " plugin output.");
  return first;
}

export function checkResource(plugin: ResourceDefinition, input: ResourceInput) {
  return repeat("resource", plugin, input, async () => {
    const claims = await plugin.resolve(Object.freeze({ ...input }));
    return call<readonly ResourceClaim[]>("plugin", {
      method: "resource",
      component: input.component,
      claims: data(claims),
    });
  });
}

export function checkTransform(plugin: FileTransform, input: TransformInput) {
  return repeat("file-transform", plugin, input, async () => {
    const output = await plugin.transform(Object.freeze({ ...input }));
    if (output !== null && typeof output !== "string") throw new Error("Invalid transform result.");
    return output;
  });
}

export async function checkSource(plugin: SourcePlugin, fixture: SourceFixture) {
  const locator = fixture?.locator;
  const responses = fixture?.responses;
  const normalized = responses === undefined ? { locator } : { locator, responses };
  const result = await repeat("source", plugin, normalized, async () => {
    let source;
    const controller = new AbortController();
    try {
      source = await plugin.load(locator, {
        offline: responses === undefined,
        signal: controller.signal,
        async getText(url) {
          if (controller.signal.aborted || !responses || !Object.hasOwn(responses, url))
            throw new Error("Missing source fixture.");
          return responses[url];
        },
      });
    } catch {
      throw new Error("Source plugin " + plugin.name + " failed to load the manifest.");
    } finally {
      controller.abort();
    }
    return call<{ names: readonly string[]; id: string }>("plugin", {
      method: "source",
      name: plugin.name,
      locator,
      text: sourceText(source, plugin.name),
    });
  });
  return result.names;
}

export async function checkResources(cases: readonly ResourceTestCase[]) {
  if (!Array.isArray(cases) || !cases.length)
    throw new Error("Expected at least one resource case.");
  const results: [string, readonly ResourceClaim[]][] = [];
  const errors: Error[] = [];
  for (const [index, entry] of cases.entries()) {
    const { plugin, input } = entry ?? {};
    try {
      const claims = await checkResource(plugin, input);
      results.push([input.component, claims]);
    } catch (cause) {
      errors.push(
        new Error(
          "cases[" +
            index +
            "] " +
            (input?.component ?? "?") +
            " (" +
            (plugin?.name ?? "?") +
            ") failed.",
          { cause },
        ),
      );
    }
  }
  const issues = call<string[]>("plugin", { method: "resources", cases: results });
  for (const message of issues) errors.push(new Error(message));
  if (errors.length)
    throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
  return results.map(([, claims]) => claims);
}
