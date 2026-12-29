import type { RegpickFailure, RegpickOptions } from "@/sdk/client.js";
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

// A child process sees the physical cwd, even when its parent supplied an alias.
function projectPath(cwd: string) {
  const absolute = path.resolve(cwd);
  try {
    return realpathSync(absolute);
  } catch {
    // Preserve normal command diagnostics for missing or inaccessible directories.
    return absolute;
  }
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
