import { Cause, Effect, Exit } from "effect";
import { beforeEach, expect, it, vi } from "vitest";
import { installationHistory } from "../history.js";

const git = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: git }),
}));

beforeEach(() => {
  git.mockReset();
});

const output = (text: string) => ({ stdout: Buffer.from(text) });

it("interrupts a pending Git lookup without a separate command signal", async () => {
  const cancel = new AbortController();
  let child: AbortSignal | undefined;
  git.mockImplementationOnce((_command, _args, options) => {
    child = options.signal;
    queueMicrotask(() => cancel.abort());
    return new Promise(() => {});
  });
  const exit = await Effect.runPromiseExit(installationHistory("/project", "HEAD"), {
    signal: cancel.signal,
  });
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(child?.aborted).toBe(true);
});

it("cancels a sibling Git blob read while preserving the original failure", async () => {
  const slow = "a".repeat(40);
  const failed = "b".repeat(40);
  const started = Promise.withResolvers<void>();
  let sibling: AbortSignal | undefined;
  git
    .mockResolvedValueOnce(output("c".repeat(40)))
    .mockResolvedValueOnce(
      output(`100644 blob ${slow}\tslow.ts\x00100644 blob ${failed}\tfailed.ts\0`),
    )
    .mockImplementation(async (_command, args, options) => {
      if (args.at(-1) === failed) {
        await started.promise;
        throw new Error("Missing Git object");
      }
      sibling = options.signal;
      started.resolve();
      return new Promise(() => {});
    });
  const history = await Effect.runPromise(installationHistory("/project", "HEAD"));
  const result = await Effect.runPromise(
    Effect.result(
      Effect.forEach(["slow.ts", "failed.ts"], (file) => history!.hash(file), { concurrency: 2 }),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ValidationError", message: expect.stringContaining("failed.ts") },
  });
  expect(sibling?.aborted).toBe(true);
});
