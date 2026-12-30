// Pinned v5 fixture vocabulary. Production state decoding and all recovery
// actions run in Rust. Only fields inspected or mutated by a probe appear here.
import { createHash } from "node:crypto";

export const LOCKFILE_VERSION = 5;
export const LOCKFILE_NAME = "regpick.lock.json";
export const BASE_DIRECTORY = ".regpick/bases";
export const JOURNAL_NAME = ".regpick-journal.json";
export const PROJECT_LOCK = ".regpick-lock";

export type ProjectState = {
  components: Record<
    string,
    {
      files: { path: string; hash?: string }[];
      version?: string;
      source?: string;
      skippedPaths?: string[];
      portableBases?: boolean;
      dependencies?: string[];
      devDependencies?: string[];
      registryDependencies?: string[];
      cssVariables?: unknown[];
      jsonProperties?: unknown[];
    }
  >;
};

export function computeHash(content: string | Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}
