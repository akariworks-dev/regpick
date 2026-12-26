import { projectMutation } from "./mutation.js";
import { visit } from "jsonc-parser";
import { decodeUtf8 } from "@/core/text.js";
import { Effect, Schema as S } from "effect";
import type { BigIntStats } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { computeHash } from "@/core/hash.js";
import { isMissing, writeAtomic } from "@/adapters/fs/files.js";
import { FileSystemError } from "@/core/errors.js";

// JSON.parse keeps the last value of a repeated key. A second owner or hash
// would disappear before the schema could inspect it. Scan decoded property
// names without materializing another tree, including nested extension data.
class InvalidState extends Error {}

export function decodeState<A, I>(
  schema: S.Codec<A, I>,
  bytes: Uint8Array,
  diagnose?: (raw: unknown) => string | undefined,
) {
  const text = decodeUtf8(bytes);
  const raw: unknown = JSON.parse(text);
  // A byte-for-byte JSON round trip proves no key was discarded.
  // Only nonstandard formatting and escapes need a second parser.
  if (text !== JSON.stringify(raw, null, text.startsWith("{\n  ") ? 2 : undefined)) {
    const stack: Set<string>[] = [];
    visit(text, {
      onObjectBegin() {
        stack.push(new Set());
      },
      onObjectProperty(name) {
        const keys = stack.at(-1)!;
        if (keys.has(name))
          throw new InvalidState(
            "Duplicate JSON property. Preserve the file and compare it with a verified checkpoint.",
          );
        keys.add(name);
      },
      onObjectEnd() {
        stack.pop();
      },
    });
  }
  const reason = diagnose?.(raw);
  if (reason) throw new InvalidState(reason);
  return S.decodeUnknownSync(schema)(raw);
}

async function stateFileInfo(file: string) {
  try {
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
    return stat;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

// Scope the metadata shortcut to one forward file batch between full
// revision checks. Reading a growing journal for every write is quadratic.
// Rollback always needs fresh bytes before it restores or deletes a file.
export function stateRevisionMatches(
  file: string,
  hash: string | null,
  phase: "commit" | "rollback",
) {
  let verified: BigIntStats | undefined;
  return async () => {
    const stat = await stateFileInfo(file);
    if (!stat) return hash === null;
    if (hash === null) return false;
    if (
      verified &&
      stat.dev === verified.dev &&
      stat.ino === verified.ino &&
      stat.size === verified.size &&
      stat.mtimeNs === verified.mtimeNs &&
      stat.ctimeNs === verified.ctimeNs
    )
      return true;
    // Two quick saves can share a timestamp on a filesystem with a coarse
    // clock. Keep reading bytes until the last change is over a second old.
    const reusable =
      phase === "commit" && stat.ctimeMs > 0n && stat.ctimeMs < BigInt(Date.now()) - 1000n;
    if (computeHash(await readFile(file)) !== hash) return false;
    verified = reusable ? stat : undefined;
    return true;
  };
}

export function readState<A, I>(
  file: string,
  schema: S.Codec<A, I>,
  guidance = "Check its format and permissions before retrying.",
  diagnose?: (raw: unknown) => string | undefined,
) {
  return Effect.tryPromise({
    try: async () => {
      if (!(await stateFileInfo(file))) return { value: null, hash: null } as const;
      // Migration, extra metadata and JSON formatting can change the
      // serialized representation. Bind writes to the original bytes.
      const bytes = await readFile(file);
      return { value: decodeState(schema, bytes, diagnose), hash: computeHash(bytes) };
    },
    catch: (cause) =>
      new FileSystemError({
        message: `Cannot read ${file}. ${cause instanceof InvalidState ? cause.message : guidance}`,
        cause,
      }),
  });
}

const serializeState = (value: unknown) => JSON.stringify(value, null, 2);

// Publish exactly the bytes that were checked against the recovery reader.
export function checkedBytes<A, I>(schema: S.Codec<A, I>, message: string) {
  const decode = S.decodeUnknownSync(S.fromJsonString(schema));
  return (value: A) =>
    Effect.try({
      try: () => {
        const text = serializeState(value);
        decode(text);
        return Buffer.from(text);
      },
      catch: (cause) => new FileSystemError({ message, cause }),
    });
}

// Keep the previous state intact until the complete replacement is on disk.
export function writeState(
  file: string,
  bytes: Uint8Array,
  expectedHash: string | null,
  journalId?: string,
) {
  return projectMutation({
    try: async () => {
      // A project may itself be reached through a symlink. Never follow
      // a symlink at the final state filename.
      const directory = await realpath(path.dirname(file));
      const target = path.join(directory, path.basename(file));
      await writeAtomic(target, bytes, {
        expectedHash,
        journalId,
      });
    },
    catch: (cause) => new FileSystemError({ message: `Failed to write ${file}`, cause }),
  });
}
