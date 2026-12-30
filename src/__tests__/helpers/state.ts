// Fixture vocabulary for v5 assertions. Only Rust reads and validates project state.
import { computeHash } from "../../../verification/probes/state.js";
export {
  LOCKFILE_NAME,
  JOURNAL_NAME,
  PROJECT_LOCK,
  BASE_DIRECTORY,
  computeHash,
} from "../../../verification/probes/state.js";

// Independent v1 encoding used when building expected review artifacts.
export function externalId(candidateId: string, name: string) {
  return computeHash(JSON.stringify(["regpick.external.id.v1", candidateId, name]));
}

export type InstalledComponent = {
  name: string;
  installedAt: string;
  source?: string;
  version?: string;
  files: {
    path: string;
    hash?: string;
    shadcnTransform?: { useClient?: "keep" };
    [key: string]: unknown;
  }[];
  skippedPaths?: string[];
  portableBases?: boolean;
  dependencies?: string[];
  devDependencies?: string[];
  registryDependencies?: string[];
  cssVariables?: {
    path: string;
    selector: string;
    name: string;
    value: string;
    managed: boolean;
  }[];
  jsonProperties?: {
    path: string;
    pointer: string;
    value: unknown;
    managed: boolean;
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
};
export type RegpickLockfile = {
  lockfileVersion: 5;
  components: Record<string, InstalledComponent>;
  [key: string]: unknown;
};
