import { Effect, Schema as S } from "effect";
import path from "node:path";
import { InstallError } from "@/core/errors.js";
import { isPackageSpec } from "@/domain/dependencies.js";
import { installCommands, type DependencyPlan } from "@/domain/models/plan.js";
import type { InstallCommand, PackageManagerPlugin } from "@/sdk/index.js";

export type Manager = Pick<PackageManagerPlugin, "name" | "detect" | "buildInstallCommands">;

function builtIn(
  name: string,
  verb: "add" | "install",
  lockfiles: readonly string[],
): Manager & { readonly lockfiles: readonly string[] } {
  return {
    name,
    lockfiles,
    detect: (cwd, fs) => lockfiles.some((file) => fs.existsSync(path.join(cwd, file))),
    buildInstallCommands: (deps, devDeps) => {
      const commands: InstallCommand[] = [];
      if (deps.length) commands.push({ command: name, args: [verb, ...deps] });
      if (devDeps.length) commands.push({ command: name, args: [verb, "-D", ...devDeps] });
      return commands;
    },
  };
}

export const defaultManager = builtIn("npm", "install", ["package-lock.json"]);
export const builtIns = [
  defaultManager,
  builtIn("yarn", "add", ["yarn.lock"]),
  builtIn("pnpm", "add", ["pnpm-lock.yaml"]),
  builtIn("bun", "add", ["bun.lockb", "bun.lock"]),
] as const;

const decodeCommands = S.decodeUnknownSync(installCommands);

export function planInstallCommands(
  manager: Manager,
  { dependencies, devDependencies }: DependencyPlan,
) {
  // Registry entries supply package specs. Flags belong to the selected manager.
  for (const spec of [...dependencies, ...devDependencies]) {
    if (!isPackageSpec(spec)) {
      return Effect.fail(
        new InstallError({ message: "Invalid dependency specification in registry" }),
      );
    }
  }
  return Effect.try({
    try: () =>
      decodeCommands(manager.buildInstallCommands([...dependencies], [...devDependencies])),
    catch: (cause) =>
      new InstallError({
        message: `Cannot prepare installation commands for ${manager.name}`,
        cause,
      }),
  });
}
