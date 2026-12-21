import { Schema as S } from "effect";
import { installedComponent, stateRecord } from "@/domain/models/installed.js";

export const LOCKFILE_VERSION = 5;
export const LockfileSchema = stateRecord({
  lockfileVersion: S.Literal(LOCKFILE_VERSION),
  components: S.Record(S.String, S.mutableKey(installedComponent)),
});

export type RegpickLockfile = typeof LockfileSchema.Type;
