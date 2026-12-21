import { Effect } from "effect";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { resolvePackageManager } from "@/execution/packageManagers/resolver.js";

describe("resolvePackageManager", () => {
  const fs = { existsSync: vi.fn<(path: string) => boolean>() };

  it("returns configured pm if not auto", async () => {
    const result = await Effect.runPromise(resolvePackageManager("/test", "yarn", fs, []));
    expect(result.name).toBe("yarn");
  });

  it("passes only the lookup capability and stops after the first match", async () => {
    const detector = vi.fn(() => true);
    const first = {
      type: "package-manager",
      apiVersion: 1,
      version: "1",
      name: "first",
      detect: detector,
      buildInstallCommands: () => [],
    } as const;
    const second = { ...first, name: "second", detect: vi.fn(() => true) };
    const service = { ...fs, writeFile: vi.fn() };
    const selected = await Effect.runPromise(
      resolvePackageManager("/test", "auto", service, [first, second]),
    );
    expect(selected).toBe(first);
    expect(detector).toHaveBeenCalledWith("/test", { existsSync: fs.existsSync });
    expect(second.detect).not.toHaveBeenCalled();
    const explicit = await Effect.runPromise(
      resolvePackageManager("/test", "second", service, [first, second]),
    );
    expect(explicit).toBe(second);
    expect(detector).toHaveBeenCalledOnce();
    expect(second.detect).not.toHaveBeenCalled();
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"],
  ])("detects %s", async (file, name) => {
    fs.existsSync.mockImplementation((p) => path.basename(p) === file);
    const result = await Effect.runPromise(resolvePackageManager("/test", "auto", fs, []));
    expect(result.name).toBe(name);
  });

  it("stops when a custom detector fails instead of selecting another package manager", async () => {
    const result = await Effect.runPromise(
      resolvePackageManager("/test", "auto", fs, [
        {
          type: "package-manager",
          apiVersion: 1,
          version: "1",
          name: "broken",
          detect: async () => {
            throw new Error("detection failed");
          },
          buildInstallCommands: () => [],
        },
      ]).pipe(Effect.result),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PluginError", message: expect.stringContaining("broken") },
    });
  });

  it("falls back to npm if no plugin detects", async () => {
    fs.existsSync.mockReturnValue(false);
    const result = await Effect.runPromise(resolvePackageManager("/test", "auto", fs, []));
    expect(result.name).toBe("npm");
  });
});
