import { createProjectCache } from "@/execution/cache.js";
import { readSource } from "../source.js";
import type { SourceContext, SourcePlugin } from "@/sdk/extensions.js";
import { createFetchHttp } from "@/execution/http/fetch.js";
import { Cause, Effect, Exit } from "effect";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NodeFileSystemLive } from "@/execution/fs/node.js";
import { registryLayer } from "@/registryLayer.js";
import { RegistryPort } from "../port.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "regpick-interrupt-"));
  return () => rm(cwd, { force: true, recursive: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const url = "https://example.test/registry.json";
function load(source: string, signal?: AbortSignal) {
  return Effect.runPromiseExit(
    Effect.flatMap(RegistryPort, (registry) =>
      registry.loadManifest(source, { indexOnly: true }),
    ).pipe(Effect.provide(registryLayer({ cwd })), Effect.provide(NodeFileSystemLive)),
    { signal },
  );
}

it.each([url, "@team/button", "fixture://button"])(
  "interrupts the underlying request for %s without a separate CLI signal",
  async (source) => {
    await writeFile(
      path.join(cwd, "components.json"),
      JSON.stringify({
        registries: { "@team": "https://example.test/{name}.json" },
      }),
    );
    if (source.startsWith("fixture:"))
      await writeFile(
        path.join(cwd, "regpick.config.mjs"),
        `export default { plugins: [{
        type: "source", apiVersion: 1, version: "1.0.0", scheme: "fixture", name: "test",
        load: (_, ctx) => ctx.getText("${url}")
      }] };`,
      );
    const cancel = new AbortController();
    let request: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_url: string, options: { signal: AbortSignal }) => {
      request = options.signal;
      queueMicrotask(() => cancel.abort());
      return new Promise<Response>((_, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), {
          once: true,
        });
      });
    });
    const exit = await load(source, cancel.signal);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(request?.aborted).toBe(true);
  },
);

it.each(["native", "shadcn"])("cancels sibling reads after a %s item fails", async (kind) => {
  await writeFile(
    path.join(cwd, "components.json"),
    JSON.stringify({
      registries: { "@team": "https://example.test/{name}.json" },
    }),
  );
  const started = Promise.withResolvers<void>();
  let sibling: AbortSignal | undefined;
  vi.stubGlobal("fetch", async (target: string, { signal }: { signal: AbortSignal }) => {
    if (target === url)
      return Response.json({ items: [{ href: "slow.json" }, { href: "failed.json" }] });
    if (target.endsWith("/failed.json")) {
      await started.promise;
      return new Response(null, { status: 503 });
    }
    sibling = signal;
    started.resolve();
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const exit = await Effect.runPromiseExit(
    Effect.flatMap(RegistryPort, (service) =>
      service.loadManifest(kind === "native" ? url : "@team", {
        names: ["slow", "failed"],
        indexOnly: true,
      }),
    ).pipe(Effect.provide(registryLayer({ cwd })), Effect.provide(NodeFileSystemLive)),
  );
  expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
    _tag: "RegistryError",
    message: expect.stringContaining("HTTP 503"),
  });
  expect(sibling?.aborted).toBe(true);
});

it.each(["success", "failure"])(
  "closes host requests when a source finishes with %s",
  async (outcome) => {
    const started = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      started.resolve();
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    let retained!: SourceContext;
    const plugin: SourcePlugin = {
      type: "source",
      apiVersion: 1,
      version: "1",
      name: "fixture",
      scheme: "fixture",
      async load(_, context) {
        retained = context;
        void context.getText(url).catch(() => undefined);
        await started.promise;
        if (outcome === "failure") throw new Error("failed");
        return "[]";
      },
    };
    const exit = await Effect.runPromiseExit(
      readSource(plugin, "fixture://registry", createFetchHttp(), false),
    );
    expect(Exit.isSuccess(exit)).toBe(outcome === "success");
    expect(signals[0].aborted).toBe(true);
    await expect(retained.getText(url)).rejects.toBeDefined();
    expect(signals).toHaveLength(1);
  },
);

it("drains a source cache write before returning an interrupted load", async () => {
  vi.stubEnv("REGPICK_CACHE_DIR", path.join(cwd, "cache"));
  const cache = createProjectCache(cwd);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const write = cache.write;
  const events: string[] = [];
  cache.write = async (...args) => {
    started.resolve();
    await finish.promise;
    await write(...args);
    events.push("published");
  };
  vi.stubGlobal("fetch", async () => new Response("[]"));
  const plugin: SourcePlugin = {
    type: "source",
    apiVersion: 1,
    version: "1",
    name: "fixture",
    scheme: "fixture",
    load: (_, context) => context.getText(url),
  };
  const pending = Effect.runPromiseExit(
    readSource(plugin, "fixture://registry", createFetchHttp({ cache }), false),
    { signal: cancel.signal },
  ).then((exit) => {
    events.push("exit");
    return exit;
  });
  await started.promise;
  cancel.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish.resolve();
  const exit = await pending;
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(events).toEqual(["published", "exit"]);
  expect(await cache.read("http", url)).toBeDefined();
});

it("bounds concurrent host reads requested by a source plugin", async () => {
  let active = 0;
  let peak = 0;
  const urls = Array.from({ length: 64 }, (_, i) => url + "?part=" + i);
  vi.stubGlobal("fetch", async (target: string) => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return new Response(target);
  });
  const plugin: SourcePlugin = {
    type: "source",
    apiVersion: 1,
    version: "1",
    name: "fixture",
    scheme: "fixture",
    async load(_, { getText }) {
      const parts = await Promise.all(urls.map(getText));
      return JSON.stringify(parts.map((name) => ({ name, files: [] })));
    },
  };
  const manifest = await Effect.runPromise(
    readSource(plugin, "fixture://registry", createFetchHttp(), false),
  );
  expect(peak).toBe(8);
  expect(manifest.items).toEqual(urls.map((name) => ({ name, files: [] })));
});

it("reads a full namespaced queue in order without repeating items", async () => {
  await writeFile(
    path.join(cwd, "components.json"),
    JSON.stringify({
      registries: { "@team": "https://example.test/{name}.json" },
    }),
  );
  const names = Array.from({ length: 2000 }, (_, i) => "item-" + i);
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (target: string) => {
    const name = path.basename(target, ".json");
    seen.push(name);
    return Response.json({ name, type: "registry:ui", files: [] });
  });
  const result = await Effect.runPromise(
    Effect.flatMap(RegistryPort, (service) =>
      service.loadManifest("@team", { names, indexOnly: true }),
    ).pipe(Effect.provide(registryLayer({ cwd })), Effect.provide(NodeFileSystemLive)),
  );
  expect(seen).toHaveLength(names.length);
  expect(result.items.map((item) => item.name)).toEqual(names.map((name) => "@team/" + name));
});
