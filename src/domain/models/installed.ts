import { Schema as S } from "effect";
import { sha256 } from "@/core/digest.js";
import { jsonPropertyFields } from "@/domain/jsonProperties.js";
import { cssVariableFields } from "@/domain/cssVariables.js";
import { shadcnImports, shadcnTransform } from "@/domain/namespaces.js";

// Retain extension fields when state is read, recovered or rewritten.
export function stateRecord<const Fields extends S.Struct.Fields>(fields: Fields) {
  return S.StructWithRest(S.Struct(fields), [S.Record(S.String, S.Unknown)]);
}

const variable = S.Struct({
  path: S.NonEmptyString.check(
    S.makeFilter(
      (path) =>
        path.endsWith(".css") &&
        !/[\\:]/.test(path) &&
        [...path].every((c) => c >= " ") &&
        !path.split("/").some((part) => !part || part === "." || part === ".."),
    ),
  ),
  ...cssVariableFields,
  managed: S.Boolean,
});

const property = S.Struct({ ...jsonPropertyFields, managed: S.Boolean });

// Omitted evidence is unknown. A present name must identify something,
// and only an explicit empty array proves there are no registry edges.
const nonBlank = S.String.check(S.isPattern(/\S/));
export const installedComponent = stateRecord({
  jsonProperties: S.optionalKey(S.Array(stateRecord(property.fields))),
  cssVariables: S.optionalKey(S.Array(stateRecord(variable.fields))),
  name: nonBlank,
  portableBases: S.optional(S.Boolean),
  shadcnImports: S.optional(shadcnImports),
  skippedPaths: S.optional(S.mutable(S.Array(S.NonEmptyString))),
  devDependencies: S.optional(S.mutable(S.Array(S.String))),
  registryDependencies: S.optionalKey(S.mutable(S.Array(nonBlank))),
  version: S.optional(S.String),
  installedAt: S.String,
  source: S.optionalKey(nonBlank),
  dependencies: S.optional(S.mutable(S.Array(S.String))),
  files: S.mutable(
    S.Array(
      stateRecord({
        path: S.NonEmptyString,
        hash: S.optionalKey(sha256),
        shadcnTransform: S.optional(shadcnTransform),
      }),
    ),
  ),
});

export type CssVariable = typeof variable.Type;
export type OwnedJsonProperty = typeof property.Type;
export type InstalledComponent = typeof installedComponent.Type;
