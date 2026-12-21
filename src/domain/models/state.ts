import type { InstalledComponent } from "./installed.js";
export type { CssVariable, OwnedJsonProperty, InstalledComponent } from "./installed.js";

export const LOCKFILE_NAME = "regpick.lock.json";
export const JOURNAL_NAME = ".regpick-journal.json";

export const PROJECT_LOCK = ".regpick-lock";
export const BASE_DIRECTORY = ".regpick/bases";

export function isStatePath(relative: string) {
  const [first, second] = relative.split(/[\\/]/);
  if (first.toLowerCase() === ".regpick" && (!second || second.toLowerCase() === "bases"))
    return true;
  return [JOURNAL_NAME, LOCKFILE_NAME, PROJECT_LOCK].includes(first.toLowerCase());
}

export type ProjectState = {
  readonly components: Record<string, InstalledComponent>;
  readonly [key: string]: unknown;
};

// Only planning and inspection use this scope. Storage keys distinguish
// same-named components from different registries.
export type StateProposal = {
  readonly next: ProjectState;
  readonly changedKeys: ReadonlySet<string> | "all";
};

export type FileBackup = {
  readonly path: string;
  readonly before: string;
} & (
  | { readonly after: string; readonly mode?: number }
  | { readonly after: null; readonly mode: number }
);
