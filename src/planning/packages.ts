import { Array as Arr, Effect } from "effect";
import type { AddFlags } from "@/domain/models/intent.js";
import type { DependencyPlan } from "@/domain/models/plan.js";
import path from "node:path";
import { ValidationError } from "@/core/errors.js";
import type { TargetOperation } from "@/engine/operationPlan.js";
import { ProjectReader } from "@/adapters/fs/port.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { resolvePackageManager } from "@/adapters/packageManagers/resolver.js";
import { builtIns, planInstallCommands } from "@/adapters/packageManagers/strategy.js";
import { ConfigTag } from "@/configuration/port.js";

// A registry can also target a manifest or lockfile as a regular source file.
const packagePaths = new Set([
  "node_modules",
  "package.json",
  "npm-shrinkwrap.json",
  ...builtIns.flatMap((manager) => manager.lockfiles),
]);
const isPackagePath = (file: string) =>
  file
    .toLowerCase()
    .split(/[\\/]/)
    .some((part) => packagePaths.has(part));

export const checkPackageTargets = Effect.fnUntraced(function* (
  cwd: string,
  targets: readonly TargetOperation[],
) {
  const { resolved: root } = yield* (yield* ProjectReader).inspectPath(cwd);
  for (const target of targets) {
    if (target.kind !== "write") continue;
    if (isPackagePath(target.path) || isPackagePath(path.relative(root, target.before.resolved)))
      return yield* new ValidationError({
        message: "Cannot write package files with --no-install: " + target.path,
      });
  }
});

// Materialize commands once. The writer uses the same arguments that were
// fingerprinted, even for custom managers with non-deterministic callbacks.
export const preparePackages = (
  plan: DependencyPlan,
  options: Pick<AddFlags, "cwd" | "offline" | "noInstall">,
  targets: readonly TargetOperation[],
) =>
  Effect.gen(function* () {
    if (options.noInstall || (!plan.dependencies.length && !plan.devDependencies.length))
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
    // Detection runs before writing, but the commands run afterwards. Record
    // the actual probe for revalidation and include only surviving writes.
    const writes = new Set(
      targets.flatMap((op) => (op.kind === "write" ? [op.id, op.before.resolved] : [])),
    );
    const manager = yield* resolvePackageManager(
      options.cwd,
      config.install.packageManager,
      { existsSync: (file) => fs.existsSync(file) || writes.has(path.resolve(file)) },
      config.plugins,
    );
    const commands = Arr.map(yield* planInstallCommands(manager, plan), ({ command, args }) => ({
      command,
      args: [...args],
    }));
    return { kind: "install", manager: manager.name, commands } as const;
  });
