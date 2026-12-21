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
