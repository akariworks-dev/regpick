import path from "node:path";
import { fileURLToPath } from "node:url";

async function projectLoader(cwd: string) {
  const { createJiti } = await import("jiti");
  const loader = createJiti(path.join(cwd, "package.json"), {
    alias: {
      "regpick/plugin": fileURLToPath(import.meta.resolve("regpick/plugin")),
      regpick: fileURLToPath(import.meta.resolve("regpick")),
    },
    fsCache: false,
    moduleCache: false,
    tryNative: false,
  });
  return { loader, resolve: (name: string) => fileURLToPath(loader.esmResolve(name)) };
}

export async function resolveProjectModule(cwd: string, name: string) {
  return (await projectLoader(cwd)).resolve(name);
}

// Resolution can follow a symlink or package entry before the reader sees
// the filename. A changed mapping can leave the old file perfectly intact.
export async function modulePathsMatch(
  cwd: string,
  entries: readonly { specifier: string; file: string }[],
) {
  const { resolve } = await projectLoader(cwd);
  return entries.every(({ specifier, file }) => resolve(specifier) === file);
}

// A second plan in the same process must see changes to config and plugin
// entry files. Native ESM imports cache by URL even with moduleCache disabled.
// Evaluate the current bytes without touching the application's module cache.
export async function readProjectModule(
  cwd: string,
  filename: string,
  source: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { loader } = await projectLoader(cwd);
  signal.throwIfAborted();
  const module = await loader.evalModule(source, {
    filename,
    async: true,
    forceTranspile: true,
  });
  return module && typeof module === "object" && "default" in module ? module.default : module;
}
