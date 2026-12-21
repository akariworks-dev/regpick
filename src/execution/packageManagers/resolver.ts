import { Effect } from "effect";
import { InstallError, PluginError } from "@/core/errors.js";
import type { RegpickPlugin } from "@/sdk/index.js";
import { builtIns, defaultManager, type Manager } from "./strategy.js";

// Return the selected implementation. No later lookup can select a different builder.
export const resolvePackageManager = Effect.fnUntraced(function* (
  cwd: string,
  configured: string,
  fs: Parameters<Manager["detect"]>[1],
  plugins: readonly RegpickPlugin[],
) {
  const managers = [...plugins.filter((plugin) => plugin.type === "package-manager"), ...builtIns];
  if (configured !== "auto") {
    const manager = managers.find(({ name }) => name === configured);
    if (!manager)
      return yield* new InstallError({
        message: `Package manager plugin not found for ${configured}`,
      });
    return manager;
  }

  // Detection is ordered. Give plugins only the synchronous lookup promised by their API.
  for (const manager of managers) {
    const detected = yield* Effect.tryPromise({
      try: async () => {
        const result = await manager.detect(cwd, { existsSync: fs.existsSync });
        if (typeof result !== "boolean") throw new Error("Expected a boolean detection result.");
        return result;
      },
      catch: (cause) =>
        new PluginError({ message: `Failed to detect package manager ${manager.name}`, cause }),
    });
    if (detected) return manager;
  }
  return defaultManager;
});
