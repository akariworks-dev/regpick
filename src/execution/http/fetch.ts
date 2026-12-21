import { registryConcurrency } from "@/core/concurrency.js";
import { projectMutation } from "../mutation.js";
import { Effect, Semaphore } from "effect";
import { NetworkError } from "@/core/errors.js";
import { parseJsonText } from "@/core/text.js";
import { readRegistryBody } from "./body.js";
import type { ProjectCache } from "@/execution/cache.js";
import { readCached } from "./cache.js";
import type { HttpPort } from "./port.js";

export function createFetchHttp(options?: { cache: ProjectCache; offline?: boolean }): HttpPort {
  // Plugin calls can bypass the registry reader's batched traversal.
  const requests = Semaphore.makeUnsafe(registryConcurrency);
  function request<T>(
    url: string,
    timeoutMs: number,
    kind: "JSON" | "text",
    decode: (body: string) => T,
  ) {
    // A cached GET can publish or evict an entry. Forward cancellation to
    // fetch and wait for any filesystem operation already in flight.
    const run = options ? projectMutation : Effect.tryPromise;
    return run({
      try: async (interrupted) => {
        const signal = AbortSignal.any([interrupted, AbortSignal.timeout(timeoutMs)]);
        if (options) return readCached(options.cache, url, signal, !!options.offline, decode);
        const response = await fetch(url, { signal });
        return decode(await readRegistryBody(response));
      },
      catch: (cause) =>
        new NetworkError({
          message: `Failed to fetch ${kind} from: ${url}${cause instanceof Error ? ". " + cause.message : ""}`,
          cause,
        }),
    }).pipe(requests.withPermit);
  }

  return {
    getJson: <T>(url: string, timeoutMs = 15000) =>
      request(url, timeoutMs, "JSON", (body) => parseJsonText(body) as T),
    getText: (url, timeoutMs = 15000) => request(url, timeoutMs, "text", (body) => body),
  };
}
