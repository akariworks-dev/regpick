import type { RegpickFailure, RegpickOptions } from "@/sdk/client.js";
import { isUtf8 } from "node:buffer";
import { realpathSync } from "node:fs";
import path from "node:path";

// Snapshot before the first await. A throwing getter can supply any value
// as its exception and a clone error can contain source text. Neither is
// an engine diagnostic or a reason to run the worker.
export function capture<T>(input: T): { data: T } | RegpickFailure {
  try {
    return { data: structuredClone(input) };
  } catch {
    return {
      schemaVersion: 1,
      status: "error",
      error: { code: "ValidationError", message: "Project inputs must contain only data." },
    };
  }
}

// Both process.cwd() and string realpath results can replace invalid
// bytes with U+FFFD, which could name a different, existing project.
function directory(bytes: Buffer) {
  if (!isUtf8(bytes)) throw new TypeError("Expected a UTF-8 project directory.");
  return bytes.toString("utf8");
}

function projectPath(cwd: string) {
  if (!cwd.isWellFormed()) throw new TypeError("Expected a UTF-8 project directory.");
  let physical: Buffer;
  try {
    physical = realpathSync.native(cwd, { encoding: "buffer" });
  } catch {
    // Let Rust diagnose a missing or inaccessible root. A relative name
    // still needs a lossless, absolute base captured at client creation.
    if (path.isAbsolute(cwd)) return cwd;
    const base = directory(realpathSync.native(".", { encoding: "buffer" }));
    if (process.platform === "win32") return path.resolve(base, cwd);
    // POSIX walks each component. Normalizing missing/.. could turn a
    // failed lookup into a successful operation on a different directory.
    return path.format({ root: "/", dir: base, base: cwd });
  }
  return directory(physical);
}

export function projectOptions(options: RegpickOptions) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("Expected Regpick client options.");
  for (const key of Object.keys(options))
    if (key !== "cwd" && key !== "offline" && key !== "signal")
      throw new TypeError(`Unknown Regpick option: ${key}`);
  const { cwd = ".", offline = false, signal } = options;
  if (typeof cwd !== "string" || !cwd.trim()) throw new TypeError("Expected a project directory.");
  if (typeof offline !== "boolean") throw new TypeError("Expected a boolean for offline.");
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new TypeError("Expected an AbortSignal.");
  return { cwd: projectPath(cwd), offline, signal };
}

export type ProjectContext = ReturnType<typeof projectOptions>;
