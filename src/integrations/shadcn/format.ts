import type { RegistryIssue, ValidationResult } from "@/domain/models/results.js";
import { itemSchema, registrySchema } from "./validators.js";

function isObject(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}

export function checkShadcnFormat(source: string, value: unknown): ValidationResult {
  const catalog =
    isObject(value) && (Object.hasOwn(value, "items") || Object.hasOwn(value, "include"));
  const validate = catalog ? registrySchema : itemSchema;
  const items: unknown[] = catalog
    ? Array.isArray(value.items)
      ? value.items
      : []
    : isObject(value)
      ? [value]
      : [];
  const fileCount = items.reduce<number>(
    (total, entry) =>
      total + (isObject(entry) && Array.isArray(entry.files) ? entry.files.length : 0),
    0,
  );
  const issues: RegistryIssue[] = [];
  if (!validate(value)) {
    for (const error of validate.errors ?? []) {
      if (error.keyword === "if") continue;
      // Nested keys can themselves contain selectors and environment names.
      const pointer = error.instancePath.replace(
        /\/(envVars|css|cssVars|meta|tailwind)\/.*/,
        "/$1",
      );
      issues.push({
        code: "schema_violation",
        path: pointer || "/",
        message: error.message ?? "invalid value",
      });
    }
  }
  return {
    command: "validate",
    status: issues.length ? "issues_found" : "ok",
    format: "shadcn",
    schema: catalog ? "registry" : "registry-item",
    source,
    componentCount: items.length,
    fileCount,
    issues,
  };
}
