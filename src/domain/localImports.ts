import { posix } from "node:path";

// Use the same destination candidates for a packed source, a built catalog
// and a consumer. A JavaScript specifier can refer to TypeScript source.
const extensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".d.ts"];
export function moduleCandidates(file: string) {
  // An explicit directory can only supply an index. Neither the neighboring
  // file (kit.js) nor a second nested index (kit/index/index.js) qualifies.
  if (file.endsWith("/")) return extensions.map((ext) => posix.join(file, "index" + ext));
  const stem = file.replace(/\.(?:jsx?|[cm]js)$/, "");
  if (stem !== file) {
    const suffixes = file.endsWith(".mjs")
      ? [".mts"]
      : file.endsWith(".cjs")
        ? [".cts"]
        : [".ts", ".tsx", ".jsx"];
    return [file, ...suffixes.map((extension) => stem + extension)];
  }
  if (/\.[cm]?tsx?$/.test(file)) return [file];
  return [file, ...extensions.flatMap((ext) => [file + ext, file + "/index" + ext])];
}

export function relativeModule(from: string, value: string) {
  if (!/^\.{1,2}(?:\/|$)/.test(value)) return;
  if (/[?#\\]/.test(value) || value.includes("\0")) return;
  // Preserve a final dot segment as a directory through normalization.
  const directory = /(?:^|\/)\.{1,2}$/.test(value);
  return posix.join(posix.dirname(from), directory ? value + "/" : value);
}

export const isModule = (file: string) => /\.[cm]?[jt]sx?$/i.test(file);

// A registry cannot infer the bundler's handling of arbitrary extensions.
export const isCodeImport = (file: string) =>
  file.endsWith("/") || !posix.extname(file) || isModule(file);

export function missingImport(
  ref: { component: string; file: string; specifier: string },
  providers: ReadonlySet<string>,
) {
  if (providers.size > 1)
    return {
      ...ref,
      code: "ambiguous_import" as const,
      message: "Multiple possible providers: " + [...providers].join(", ") + ".",
    };
  const [dependency] = providers;
  return {
    ...ref,
    code: "missing_import" as const,
    ...(dependency && { dependency }),
    message: dependency
      ? "Add " + dependency + " to registryDependencies of " + ref.component + "."
      : "No file provides this import. Check the target or declare the missing registry dependency.",
  };
}
