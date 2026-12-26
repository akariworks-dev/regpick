import { Context, Effect, Layer } from "effect";
import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { FileSystemError, ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import type { InputSnapshot, InputLocation, FileInput } from "@/domain/models/plan.js";
import { ProjectReader } from "./port.js";

export const inputsChanged = () =>
  new ValidationError({ message: "Project inputs changed while planning. Retry the command." });

const location = ({ resolved, exists, regular }: InputLocation) => ({ resolved, exists, regular });

// An editor can replace an input with a special file while a prompt is open.
// Never try to read a pipe. A symlink to a regular input remains supported.
const readInput = Effect.fnUntraced(function* (
  fs: typeof ProjectReader.Service,
  { resolved, exists, regular }: InputLocation,
) {
  if (exists && !regular && !(yield* fs.stat(resolved)).isFile())
    return yield* new FileSystemError({ message: "Expected a regular input file: " + resolved });
  return yield* fs.readFile(resolved);
});

// One recorder per plan, including the config and plugins loaded for it.
// Re-reading an input must never silently replace the first observation.
function capture(fs: typeof ProjectReader.Service) {
  const files = new Map<string, FileInput>();
  const locations = new Map<string, InputLocation>();
  const probes = new Map<string, boolean>();
  const modules: { specifier: string; file: string }[] = [];
  let configSources: readonly string[] | undefined;
  let changed = false;
  function record<T>(map: Map<string, T>, file: string, value: T) {
    const key = path.resolve(file);
    if (!map.has(key)) map.set(key, value);
    else if (!isDeepStrictEqual(map.get(key), value)) changed = true;
  }
  function observe(file: string, resolved: string, bytes: Uint8Array | string) {
    record(files, file, { resolved, hash: computeHash(bytes) });
  }

  const inspectPath = (file: string) =>
    fs
      .inspectPath(file)
      .pipe(Effect.tap((info) => Effect.sync(() => record(locations, file, location(info)))));
  const reader = {
    inspectPath,
    pathExists: (file: string) => Effect.map(inspectPath(file), (info) => info.exists),
    existsSync(file: string) {
      const exists = fs.existsSync(file);
      record(probes, file, exists);
      return exists;
    },
    readFile: Effect.fnUntraced(function* (file: string) {
      const info = yield* fs.inspectPath(file);
      const bytes = yield* readInput(fs, info);
      observe(file, info.resolved, bytes);
      return bytes;
    }),
  };
  return {
    reader,
    // Both existing files and previously excluded missing paths influence
    // selection. Only existing targets have bytes to check again.
    skippedTarget(file: string, { resolved, hash }: { resolved: string; hash: string | null }) {
      const exists = hash !== null;
      if (exists) record(files, file, { resolved, hash });
      record(locations, file, { resolved, exists, regular: exists });
    },
    // Capture the exact bytes parsed so verification never runs project code twice.
    async readModule(file: string, signal: AbortSignal, specifier?: string) {
      if (specifier !== undefined) modules.push({ specifier, file });
      const resolved = await realpath(file);
      if (!(await stat(resolved)).isFile()) throw new Error("Expected a regular module file.");
      const bytes = await readFile(resolved, { signal });
      observe(file, resolved, bytes);
      return bytes;
    },
    discovered(paths: readonly string[]) {
      configSources = [...paths];
    },
    snapshot: Effect.suspend(() =>
      changed
        ? Effect.fail(inputsChanged())
        : Effect.succeed({
            files: Object.fromEntries(files),
            locations: Object.fromEntries(locations),
            probes: Object.fromEntries(probes),
            configSources,
            modules: [...modules],
          } satisfies InputSnapshot),
    ),
  };
}

export class ProjectInputs extends Context.Service<ProjectInputs, ReturnType<typeof capture>>()(
  "ProjectInputs",
) {}
export const InputLayer = Layer.effect(ProjectInputs, Effect.map(ProjectReader, capture));

export const verifyInputFiles = Effect.fnUntraced(function* (inputs: InputSnapshot) {
  const fs = yield* ProjectReader;
  const check = Effect.gen(function* () {
    for (const [file, existed] of Object.entries(inputs.probes))
      if (fs.existsSync(file) !== existed) return yield* inputsChanged();
    yield* Effect.forEach(
      Object.entries(inputs.locations),
      ([file, before]) =>
        Effect.gen(function* () {
          if (!isDeepStrictEqual(before, location(yield* fs.inspectPath(file))))
            return yield* inputsChanged();
        }),
      { concurrency: 8, discard: true },
    );
    yield* Effect.forEach(
      Object.entries(inputs.files),
      ([file, before]) =>
        Effect.gen(function* () {
          const info = yield* fs.inspectPath(file);
          if (
            !info.exists ||
            info.resolved !== before.resolved ||
            computeHash(yield* readInput(fs, info)) !== before.hash
          )
            return yield* inputsChanged();
        }),
      { concurrency: 8, discard: true },
    );
  });
  yield* check.pipe(Effect.mapError(inputsChanged));
});
