import { Schema as S } from "effect";
import type { RegistryFile, RegistryItem } from "./registry.js";

export type PlannedWrite = {
  item: RegistryItem;
  sourceFile: RegistryFile;
  absoluteTarget: string;
  relativeTarget: string;
};

export type DependencyPlan = {
  dependencies: string[];
  devDependencies: string[];
};

export type InstallPlan = {
  selectedItems: RegistryItem[];
  plannedWrites: PlannedWrite[];
};

export type OverwritePolicy = "prompt" | "overwrite" | "skip";

export type Write = { id: string; content: string };
export type CheckedWrite = Write & { resolved: string; expectedHash: string | null };

// A manager must supply at least one valid command when packages are required.
const argument = S.String.check(S.makeFilter((value) => !value.includes("\0")));
export const installCommands = S.NonEmptyArray(
  S.Struct({
    command: argument.check(S.isNonEmpty(), S.isTrimmed()),
    args: S.Array(argument),
  }),
);
export type PlannedCommands = typeof installCommands.Type;
const plannedPackages = S.Union([
  S.Struct({ kind: S.Literals(["none", "offline"]), commands: S.Tuple([]) }),
  S.Struct({ kind: S.Literal("install"), manager: S.NonEmptyString, commands: installCommands }),
]);
export type PlannedPackages = typeof plannedPackages.Type;
export const isPlannedPackages = S.is(plannedPackages);

export type InputLocation = { resolved: string; exists: boolean; regular: boolean };
export type FileInput = { resolved: string; hash: string };

// Only immutable evidence leaves a planning run. No executable config, file
// contents or callbacks are needed to verify it after an interactive prompt.
export type InputSnapshot = {
  readonly files: Readonly<Record<string, FileInput>>;
  readonly locations: Readonly<Record<string, InputLocation>>;
  readonly probes: Readonly<Record<string, boolean>>;
  readonly configSources?: readonly string[];
  readonly modules: readonly { specifier: string; file: string }[];
};
