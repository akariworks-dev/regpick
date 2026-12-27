import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parseTree,
  type Edit,
  type ParseError,
} from "jsonc-parser";
import { uniqueKeys } from "@/configuration/json.js";
import { decodeUtf8 } from "@/core/text.js";
import { isGitMetadata, isProjectFile } from "@/domain/pathPolicy.js";
import {
  compilerText,
  proposedTree,
  type Entries,
  type ProposedSource,
} from "./typescriptFiles.js";

export function locationAt(text: string, pos: number) {
  if (pos < 0 || pos > text.length) return;
  const lines = text.slice(0, pos).split(/\r\n|[\r\n\u2028\u2029]/);
  return { line: lines.length, column: lines.at(-1)!.length + 1 };
}

// 7.0.2's JS decoder can strip a second BOM from the returned source text.
// The native span and diagnostics still count that character in UTF-16.
export function nativeText({ text, end }: { text: string; end: number }) {
  if (end === text.length) return text;
  if (end === text.length + 1) return "\uFEFF" + text;
  throw new Error("Unrecognized TypeScript source span.");
}

// The 7.0 snapshot API takes a config file, not option overrides. Keep the
// original path so relative includes, paths and extends retain their meaning.
export function previewConfig(config: string, cwd = path.dirname(config)) {
  const rootDir = realpathSync.native(cwd);
  const file = realpathSync.native(config);
  if (!isProjectFile(rootDir, file) || isGitMetadata(path.relative(rootDir, file)))
    return { reason: "Choose a TypeScript configuration inside the project." };
  const errors: ParseError[] = [];
  const original = compilerText(decodeUtf8(readFileSync(file)));
  const root = parseTree(original, errors, { allowTrailingComma: true });
  const invalid = "Invalid TypeScript configuration. Check it with tsc --noEmit.";
  if (!root || root.type !== "object" || errors.length) return { reason: invalid };
  try {
    uniqueKeys(root);
  } catch {
    return { reason: invalid };
  }
  const refs = findNodeAtLocation(root, ["references"]);
  if (refs && (refs.type !== "array" || refs.children?.length))
    return { reason: "Choose a single TypeScript configuration without project references." };
  const opts = findNodeAtLocation(root, ["compilerOptions"]);
  if (opts && opts.type !== "object") return { reason: invalid };
  let text = original;
  const edits: Edit[] = [];
  const overrides = { noEmit: true, noCheck: false, traceResolution: false };
  for (const [key, value] of Object.entries(overrides)) {
    const field = ["compilerOptions", key];
    const previous = findNodeAtLocation(root, field);
    if (previous && previous.type !== "boolean") return { reason: invalid };
    if (previous?.value === value) continue;
    const change = modify(text, field, value, {});
    if (change.length !== 1) return { reason: invalid };
    edits.unshift(change[0]);
    text = applyEdits(text, change);
  }
  // Walk the edits backwards. Never point into an option we synthesized.
  function location(pos: number) {
    for (const edit of edits) {
      if (pos < edit.offset) continue;
      if (pos < edit.offset + edit.content.length) return;
      pos += edit.length - edit.content.length;
    }
    return locationAt(original, pos);
  }
  return { text, location, file };
}

// Only directories with new descendants need a custom listing. Preserve the
// files and symlinked directories on disk alongside the virtual entries.
function combinedEntries(dir: string, extra: Entries): Entries {
  const files = new Set(extra.files);
  const directories = new Set(extra.directories);
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const item = entry.isSymbolicLink()
        ? statSync(path.join(dir, entry.name), { throwIfNoEntry: false })
        : entry;
      if (item?.isDirectory()) directories.add(entry.name);
      else if (item?.isFile()) files.add(entry.name);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { files: [...files], directories: [...directories] };
}

export function nativeFiles(
  cwd: string,
  config: string,
  contents: string,
  sources: readonly ProposedSource[],
) {
  const created = sources.flatMap(({ before }) => (before.hash === null ? [before.resolved] : []));
  const { tree, physical } = proposedTree(cwd, created);
  const root = physical(cwd);
  const settings = physical(config);
  if (!isProjectFile(root, settings) || isGitMetadata(path.relative(root, settings)))
    throw new Error("Configuration moved.");
  const overlay = new Map<string, string>();
  for (const { id, before, content } of sources) {
    const file = physical(id);
    if (file !== before.resolved || !isProjectFile(root, file) || overlay.has(file))
      throw new Error("Expected unique physical files in the project.");
    overlay.set(file, compilerText(content));
  }

  // Returning undefined delegates to the compiler's real filesystem. A
  // callback failure must never silently turn into a check of the old file.
  const served = new Set<string>();
  let failed = false;
  function guarded<T>(read: (file: string) => T) {
    return (name: string) => {
      if (!path.isAbsolute(name)) return undefined;
      try {
        return read(physical(name));
      } catch {
        failed = true;
        return undefined;
      }
    };
  }
  const fs = {
    readFile: guarded((file) => {
      const text = file === settings ? contents : overlay.get(file);
      if (text !== undefined) served.add(file);
      return text;
    }),
    fileExists: guarded((file) => overlay.has(file) || undefined),
    directoryExists: guarded((dir) => tree.has(dir) || undefined),
    getAccessibleEntries: guarded((dir) => {
      const extra = tree.get(dir);
      return extra && combinedEntries(dir, extra);
    }),
  };
  return { fs, overlay, physical, served, failed: () => failed };
}
