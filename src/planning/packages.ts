import { Array as Arr, Effect } from "effect";
import type { DependencyPlan } from "@/domain/models/plan.js";
import path from "node:path";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { resolvePackageManager } from "@/adapters/packageManagers/resolver.js";
import { builtIns, planInstallCommands } from "@/adapters/packageManagers/strategy.js";
import { ConfigTag } from "@/configuration/port.js";

// Materialize commands once. The writer uses the same arguments that were
// fingerprinted, even for custom managers with non-deterministic callbacks.
export const preparePackages = (
  plan: DependencyPlan,
  options: { cwd: string; offline?: boolean },
) =>
  Effect.gen(function* () {
    if (!plan.dependencies.length && !plan.devDependencies.length)
      return { kind: "none", commands: [] } as const;
    const { reader: fs } = yield* ProjectInputs;
    // Lockfiles affect both manager selection and the package operation.
    // Bind present and missing files before running any manager callback.
    for (const manager of builtIns)
      for (const name of manager.lockfiles) {
        const file = path.join(options.cwd, name);
        if (yield* fs.pathExists(file)) yield* fs.readFile(file);
      }
    if (options.offline) return { kind: "offline", commands: [] } as const;
    const config = yield* ConfigTag;
    const manager = yield* resolvePackageManager(
      options.cwd,
      config.install.packageManager,
      fs,
      config.plugins,
    );
    const commands = Arr.map(yield* planInstallCommands(manager, plan), ({ command, args }) => ({
      command,
      args: [...args],
    }));
    return { kind: "install", manager: manager.name, commands } as const;
  });
