import { Effect } from "effect";
import path from "node:path";
import { ConfigError } from "@/core/errors.js";
import { DEFAULT_CONFIG } from "@/domain/configModel.js";
import { readProjectJson } from "@/adapters/fs/project.js";
import { InputLayer, ProjectInputs } from "@/adapters/fs/snapshot.js";
import { generateConfigCode, type ConfigFormat } from "./generator.js";
import { computeHash } from "@/core/hash.js";
import { localConfigFile } from "./sources.js";

type FileSystem = typeof ProjectInputs.Service.reader;

function defaultFormat(fs: FileSystem, cwd: string) {
  return Effect.gen(function* () {
    if (yield* fs.pathExists(path.join(cwd, "tsconfig.json"))) return "ts";
    const file = path.join(cwd, "package.json");
    if (!(yield* fs.pathExists(file))) return "mjs";
    const pkg = yield* readProjectJson(fs, file).pipe(Effect.catch(() => Effect.succeed(null)));
    return pkg && typeof pkg === "object" && "type" in pkg && pkg.type === "commonjs"
      ? "cjs"
      : "mjs";
  });
}

function formatOf(filePath: string): ConfigFormat {
  const ext = path.extname(filePath);
  if (ext === ".cjs") return "cjs";
  if (ext === ".ts") return "ts";
  if (ext === ".json") return "json";
  return "mjs";
}

export const prepareInit = (cwd: string) =>
  Effect.gen(function* () {
    const inputs = yield* ProjectInputs;
    const fs = inputs.reader;
    // Init can replace a broken config, so only discover the local file.
    const root = (yield* fs.inspectPath(cwd)).resolved;
    const existing = yield* localConfigFile(root);
    const filePath =
      existing ?? path.join(root, `regpick.config.${yield* defaultFormat(fs, root)}`);
    const target = yield* fs.inspectPath(filePath);
    if (target.resolved !== filePath || (target.exists && !target.regular))
      return yield* new ConfigError({ message: "Use a regular local config without symlinks." });
    const expectedHash = existing ? computeHash(yield* fs.readFile(filePath)) : null;
    const content = generateConfigCode(DEFAULT_CONFIG, formatOf(filePath));
    return {
      cwd,
      filePath,
      exists: Boolean(existing),
      expectedHash,
      content,
      inputs: yield* inputs.snapshot,
    };
  }).pipe(Effect.provide(InputLayer));
