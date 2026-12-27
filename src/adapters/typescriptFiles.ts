import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

type Compiler = typeof import("typescript");
type Patterns = readonly string[] | undefined;
export type Entries = { files: string[]; directories: string[] };
export type ProposedSource = {
  id: string;
  before: { resolved: string; hash: string | null };
  content: string;
};

// Both compilers strip one UTF-8 signature when reading from disk. Virtual
// reads bypass that decoder. Keep any second BOM as part of the source.
export const compilerText = (content: string) => content.replace(/^\uFEFF/, "");

// The JS compiler exposes its glob matcher at runtime. Use its own include,
// exclude, traversal order and symlink rules for new files. A compiler that
// lacks this hook cannot safely discover proposed roots from globs.
type Matcher = {
  matchFiles(
    root: string,
    extensions: Patterns,
    excludes: Patterns,
    includes: Patterns,
    caseSensitive: boolean,
    cwd: string,
    depth: number | undefined,
    entries: (dir: string) => Entries,
    realpath: (file: string) => string,
  ): string[];
};

export function proposedTree(cwd: string, created: readonly string[]) {
  // Resolve existing ancestors even when the entire subtree is still virtual.
  // Cache only within this preview. A later plan may see a retargeted link.
  const paths = new Map<string, string>();
  function physical(name: string): string {
    const file = path.resolve(cwd, name);
    const known = paths.get(file);
    if (known) return known;
    const parent = path.dirname(file);
    const resolved =
      parent === file || lstatSync(file, { throwIfNoEntry: false })
        ? realpathSync.native(file)
        : path.join(physical(parent), path.basename(file));
    paths.set(file, resolved);
    return resolved;
  }

  const tree = new Map<string, Entries>();
  const project = physical(cwd);
  function directory(dir: string): Entries {
    const known = tree.get(dir);
    if (known) return known;
    const entries: Entries = { files: [], directories: [] };
    tree.set(dir, entries);
    const parent = path.dirname(dir);
    if (dir !== project && dir !== parent) directory(parent).directories.push(path.basename(dir));
    return entries;
  }
  for (const file of created) directory(path.dirname(file)).files.push(path.basename(file));
  return { physical, tree };
}

export function proposedFiles(ts: Compiler, cwd: string, created: readonly string[]) {
  const { physical, tree } = proposedTree(cwd, created);
  function entries(dir: string): Entries {
    const extra = tree.get(physical(dir));
    const files = ts.sys
      .readDirectory(dir, undefined, undefined, undefined, 1)
      .map((f) => path.basename(f));
    const directories = ts.sys.getDirectories(dir);
    if (!extra) return { files, directories };
    return {
      files: [...files, ...extra.files],
      directories: [...new Set([...directories, ...extra.directories])],
    };
  }
  const readDirectory: Compiler["sys"]["readDirectory"] = (
    root,
    extensions,
    excludes,
    includes,
    depth,
  ) =>
    (ts as Compiler & Matcher).matchFiles(
      root,
      extensions,
      excludes,
      includes,
      ts.sys.useCaseSensitiveFileNames,
      cwd,
      depth,
      entries,
      physical,
    );
  return { physical, readDirectory: created.length ? readDirectory : ts.sys.readDirectory };
}
