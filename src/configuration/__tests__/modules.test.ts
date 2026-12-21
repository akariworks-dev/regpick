import { Cause, Effect, Exit } from "effect";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConfigError, PluginError } from "@/core/errors.js";
import { withProjectLock } from "@/execution/projectLock.js";
import { readConfig } from "../loader.js";
import * as modules from "../module.js";
import { loadPlugins } from "../plugins.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "regpick-modules-"));
  return () => rm(cwd, { force: true, recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const plugin = {
  type: "file-transform",
  apiVersion: 1,
  name: "example",
  version: "1",
  transform: ({ content }: { content: string }) => content,
} as const;

it.each(["invalid", "duplicate", "missing"] as const)(
  "stops before evaluating another module when plugin loading fails (%s)",
  async (kind) => {
    const load = vi.spyOn(modules, "readProjectModule").mockImplementation(async () => {
      if (kind === "missing") throw new Error("module missing");
      return kind === "duplicate" ? plugin : {};
    });
    const result = await Effect.runPromise(
      Effect.result(loadPlugins([plugin, "./first.js", "./later.js"], cwd)),
    );
    const message = {
      invalid: "Invalid plugin provided from module: ./first.js",
      duplicate: "Duplicate extension: example",
      missing: "Failed to load plugin module: ./first.js",
    }[kind];
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PluginError", message: expect.stringContaining(message) },
    });
    expect(load.mock.calls.map(([, file]) => file)).toEqual(["./first.js"]);
  },
);

it.each(["config", "plugin"])(
  "waits for active %s evaluation before leaving a cancelled write session",
  async (kind) => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const cancel = new AbortController();
    const load = vi.spyOn(modules, "readProjectModule").mockImplementation(async () => {
      started.resolve();
      await finish.promise;
      events.push("settled");
      return kind === "config" ? {} : plugin;
    });
    await writeFile(path.join(cwd, "regpick.config.js"), "export default {}");
    const operation: Effect.Effect<void, ConfigError | PluginError> =
      kind === "config"
        ? Effect.asVoid(readConfig(cwd))
        : Effect.asVoid(loadPlugins(["./one.js", "./two.js"], cwd));
    const result = Effect.runPromiseExit(
      withProjectLock(
        cwd,
        operation.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              events.push("leaving lock");
            }),
          ),
        ),
      ),
      { signal: cancel.signal },
    );
    await started.promise;
    cancel.abort();
    await Effect.runPromise(Effect.yieldNow);
    finish.resolve();
    const exit = await result;
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(events).toEqual(["settled", "leaving lock"]);
    expect(load).toHaveBeenCalledOnce();
  },
);
