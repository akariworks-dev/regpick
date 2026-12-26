import { stat } from "node:fs/promises";
import { modulePathsMatch } from "./module.js";
import path from "node:path";
import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { InputSnapshot } from "@/domain/models/plan.js";
import { inputsChanged, verifyInputFiles } from "@/adapters/fs/snapshot.js";
import { ConfigError } from "@/core/errors.js";

const extensions = ["json", "js", "ts", "mjs", "cjs"];
const supported = new Set(extensions.map((ext) => "regpick.config." + ext));

// Discover retired names so that a project cannot silently lose its settings.
const names = ["regpick.config", "regpick", ".regpickrc", "regpickrc"].flatMap((stem) => [
  ...extensions.map((ext) => stem + "." + ext),
  stem,
]);

// Probe known names instead of listing potentially large directories. stat
// follows file symlinks. Keep declaration order regardless of I/O order.
async function filesIn(directory: string, candidates: string[]) {
  const paths = candidates.map((name) => path.join(directory, name));
  const present = await Promise.all(
    paths.map((file) =>
      stat(file).then(
        (entry) => entry.isFile(),
        () => false,
      ),
    ),
  );
  return paths.filter((_, index) => present[index]);
}

// Nearer files win. All standalone configs precede all package settings,
// even a parent's config and a child's package.json.
export async function discoverConfigFiles(cwd: string, localOnly = false) {
  const configs: string[] = [];
  const packages: string[] = [];
  const candidates = localOnly ? names : [...names, "package.json"];
  for (let dir = path.resolve(cwd); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const files = await filesIn(dir, candidates);
    if (localOnly) return files;
    for (const file of files) {
      if (path.basename(file) === "package.json") packages.push(file);
      else configs.push(file);
    }
  }
  return configs.concat(packages);
}

// Repeat discovery only. Re-evaluating the configuration could run project
// code a second time and change the plan being verified.
export const verifyProjectInputs = Effect.fnUntraced(function* (
  cwd: string,
  snapshot: InputSnapshot,
) {
  if (snapshot.configSources) {
    const current = yield* Effect.tryPromise({
      try: () => discoverConfigFiles(cwd),
      catch: inputsChanged,
    });
    if (!isDeepStrictEqual(current, snapshot.configSources)) return yield* inputsChanged();
  }
  yield* verifyInputFiles(snapshot);
  if (snapshot.modules.length) {
    const current = yield* Effect.tryPromise({
      try: () => modulePathsMatch(cwd, snapshot.modules),
      catch: inputsChanged,
    });
    if (!current) return yield* inputsChanged();
  }
});

export function checkConfigFiles(files: string[]) {
  const directories = new Map<string, string>();
  for (const file of files) {
    const name = path.basename(file);
    if (name === "package.json") continue;
    if (!supported.has(name)) {
      const ext = path.extname(name).slice(1);
      const target = "regpick.config." + (extensions.includes(ext) ? ext : "json");
      throw new ConfigError({
        message: `Unsupported config ${file}. Move settings to ${target} in the same directory. Merge with any existing config first.`,
      });
    }
    const directory = path.dirname(file);
    const previous = directories.get(directory);
    if (previous)
      throw new ConfigError({
        message: `Multiple local Regpick configs in ${directory}. Combine ${previous} and ${name} into one file.`,
      });
    directories.set(directory, name);
  }
}

export function localConfigFile(directory: string) {
  return Effect.tryPromise({
    try: async () => {
      const files = await discoverConfigFiles(directory, true);
      checkConfigFiles(files);
      return files[0];
    },
    catch: (cause) =>
      cause instanceof ConfigError
        ? cause
        : new ConfigError({ message: "Failed to resolve config sources", cause }),
  });
}
