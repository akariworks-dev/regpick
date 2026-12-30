import { Schema as S } from "effect";

// These names and their order are part of the v1 JSON schema. The JS
// adapter validates Rust diagnostics without constructing domain errors.
export const appErrorKinds = [
  "ConfigError",
  "RegistryError",
  "InstallError",
  "UserCancelled",
  "ValidationError",
  "RuntimeError",
  "FileSystemError",
  "JsonError",
  "NetworkError",
  "PluginError",
] as const;

// Shared by the producer, the standalone reader and schema generation.
export const schemaVersion = 1;
export const mergeIssues = [
  "untracked",
  "deleted",
  "missing_base",
  "unsupported",
  "too_large",
  "too_complex",
  "overlap",
] as const;
export const mergeIssue = S.Literals(mergeIssues);
export const text = S.String;
export const nullable = S.NullOr(text);
export { sha256 } from "./digest.js";
export const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
export const component = { name: text, source: nullable };
export const componentId = S.Struct(component).annotate({ identifier: "ComponentId" });
export const findings = S.Literals(["ok", "issues_found"]);
const requirement = S.Struct({
  component: text,
  source: S.optionalKey(text),
  version: S.optionalKey(text),
});
const dependency = {
  package: text,
  declared: S.optionalKey(text),
  requirements: S.mutable(S.Array(requirement)),
  reason: S.Literals(["incompatible", "ambiguous", "unverified"]),
};
export const dependencyIssue = S.Struct(dependency).annotate({ identifier: "DependencyIssue" });
export const conflict = S.Struct({
  code: S.Literal("dependency_conflict"),
  ...dependency,
}).annotate({
  identifier: "DependencyConflict",
});

const validationDetails = S.Union([
  S.Struct({ reason: S.Literal("no_components") }),
  S.Struct({ conflicts: S.Array(dependencyIssue) }),
  S.Struct({ unverifiedComponents: S.Array(componentId) }),
  S.Struct({
    dependents: S.Array(S.Struct({ name: text, source: nullable, dependency: text })),
  }),
]);

export const failureFields = S.Struct({
  code: S.Literals(appErrorKinds),
  message: S.String,
  details: S.optionalKey(validationDetails),
});
