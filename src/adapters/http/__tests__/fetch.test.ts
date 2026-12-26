import { Cause, Effect, Exit } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { createFetchHttp } from "../fetch.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["getJson", "getText"] as const)(
  "%s keeps its timeout when the CLI supplies a cancellation signal",
  async (method) => {
    const cli = new AbortController();
    const timeout = new AbortController();
    const createTimeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    vi.stubGlobal("fetch", async (_url: string, { signal }: RequestInit) => {
      timeout.abort(new DOMException("Timeout", "TimeoutError"));
      signal?.throwIfAborted();
      return Response.json({ late: true });
    });

    const result = await Effect.runPromise(
      Effect.result(createFetchHttp()[method]("https://registry.test/item.json", 50)),
      { signal: cli.signal },
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "NetworkError", cause: { name: "TimeoutError" } },
    });
    expect(createTimeout).toHaveBeenCalledWith(50);
    expect(cli.signal.aborted).toBe(false);
  },
);

it("forwards CLI cancellation before the request timeout", async () => {
  const cli = new AbortController();
  let request: AbortSignal | undefined;
  vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => {
    request = signal;
    queueMicrotask(() => cli.abort());
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const result = await Effect.runPromiseExit(createFetchHttp().getText("https://registry.test/"), {
    signal: cli.signal,
  });
  expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
  expect(request?.aborted).toBe(true);
});

it("shares slots between JSON and text, drops cancelled waiters and releases active slots", async () => {
  const client = createFetchHttp();
  const controller = new AbortController();
  const active: AbortSignal[] = [];
  const full = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (url: string, { signal }: { signal: AbortSignal }) => {
    if (url === "https://other.test/") return new Response("independent");
    active.push(signal);
    if (active.length === 8) full.resolve();
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const reads = Array.from({ length: 32 }, (_, i) =>
    i % 2
      ? client.getJson("https://registry.test/json")
      : client.getText("https://registry.test/text"),
  );
  const pending = Effect.runPromiseExit(Effect.all(reads, { concurrency: "unbounded" }), {
    signal: controller.signal,
  });
  await full.promise;
  const other = createFetchHttp();
  expect(await Effect.runPromise(other.getText("https://other.test/"))).toBe("independent");
  controller.abort();
  const exit = await pending;
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(active).toHaveLength(8);
  expect(active.every((signal) => signal.aborted)).toBe(true);
  vi.stubGlobal("fetch", async () => new Response("ok"));
  expect(await Effect.runPromise(client.getText("https://registry.test/next"))).toBe("ok");
});
