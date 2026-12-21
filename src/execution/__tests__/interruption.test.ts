import { Cause, Effect, Exit } from "effect";
import { cp, mkdir, mkdtemp, readdir, rename, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computeHash } from "@/core/hash.js";
import { PROJECT_LOCK } from "@/domain/models/state.js";
import { installPackages } from "@/execution/exec/service.js";
import { writePortableBase } from "@/execution/portableBases.js";
import { withProjectLock } from "@/execution/projectLock.js";
import { writeState } from "@/execution/stateFile.js";
import * as files from "../fs/files.js";
import { NodeFileSystemLive } from "../fs/node.js";
import { FileSystemPort } from "../fs/port.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("execa", () => ({ execa: execute }));

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "regpick-write-interruption-"));
  return () => rm(cwd, { force: true, recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  execute.mockReset();
});

it.each(["target", "state", "base", "package manager"])(
  "keeps the lock until a pending %s write settles",
  async (kind) => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    vi.spyOn(files, "writeAtomic").mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      events.push("settled");
    });
    execute.mockImplementationOnce(
      async (_command, _args, { cancelSignal }: { cancelSignal: AbortSignal }) => {
        cancelSignal.addEventListener("abort", () => events.push("cancelled"), { once: true });
        started.resolve();
        await finish.promise;
        events.push("settled");
        cancelSignal.throwIfAborted();
      },
    );
    const cancel = new AbortController();
    const file = path.join(cwd, "target");
    const change = Effect.gen(function* () {
      const fs = yield* FileSystemPort;
      if (kind === "target") yield* fs.writeFile(file, "new", { expectedHash: null });
      else if (kind === "state") yield* writeState(file, Buffer.from("new"), null);
      else if (kind === "package manager")
        yield* installPackages(cwd, [
          { command: "npm", args: ["install"] },
          { command: "npm", args: ["install", "another"] },
        ]);
      else yield* writePortableBase(cwd, computeHash("new"), "new");
      events.push("next step");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          events.push("leaving lock");
        }),
      ),
    );
    const result = Effect.runPromiseExit(
      withProjectLock(cwd, () => change).pipe(Effect.provide(NodeFileSystemLive)),
      { signal: cancel.signal },
    );
    await started.promise;
    cancel.abort();
    // Give the interrupted fiber a turn while the underlying Promise is still blocked.
    await Effect.runPromise(Effect.yieldNow);
    finish.resolve();
    const exit = await result;
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    if (kind === "package manager") {
      expect(execute).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["cancelled", "settled", "leaving lock"]);
    } else expect(events).toEqual(["settled", "leaving lock"]);
    expect(await readdir(cwd)).not.toContain(PROJECT_LOCK);
  },
);

it("reports an unreleasable lock as a filesystem failure and preserves the replacement", async () => {
  const directory = path.join(cwd, PROJECT_LOCK);
  const replaceMarker = Effect.promise(async () => {
    const [name] = await readdir(directory);
    const marker = path.join(directory, name);
    await unlink(marker);
    await mkdir(marker);
  });
  const result = await Effect.runPromise(Effect.result(withProjectLock(cwd, () => replaceMarker)));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "FileSystemError", message: expect.stringContaining("Cannot unlock project") },
  });
  expect(await readdir(directory)).toHaveLength(1);
});

it("leaves a replacement lock intact even if it contains a copy of the marker", async () => {
  const directory = path.join(cwd, PROJECT_LOCK);
  const displaced = path.join(cwd, "displaced");
  const result = await Effect.runPromise(
    Effect.result(
      withProjectLock(cwd, (verify) =>
        Effect.gen(function* () {
          yield* verify;
          yield* Effect.promise(async () => {
            await rename(directory, displaced);
            await cp(displaced, directory, { recursive: true });
          });
          yield* verify;
        }),
      ),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSystemError" } });
  expect(await readdir(directory)).toEqual(await readdir(displaced));
  expect(await readdir(directory)).toHaveLength(1);
});
