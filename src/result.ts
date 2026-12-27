import { Option, Schema } from "effect";
import { parseReviewJson } from "./core/uniqueJson.js";
import { schemaVersion } from "./domain/models/resultFields.js";
import { resultSchema } from "./domain/models/results.js";
import type { RegpickResult } from "./sdk/results.generated.js";

export type { RegpickResult };

export type ParsedRegpickResult =
  | { readonly status: "parsed"; readonly result: RegpickResult }
  | { readonly status: "invalid_json" }
  | { readonly status: "invalid_result" }
  | { readonly status: "unsupported_version"; readonly schemaVersion: number };

const decode = Schema.decodeUnknownOption(resultSchema(), { onExcessProperty: "error" });

/**
 * Read one CLI JSON document, before duplicate keys can be lost to JSON.parse.
 * A parsed document can describe a failed command. Check result.status separately.
 * This validates the wire format only, never the truth of a report or plan.
 */
export function parseRegpickResult(input: string | Uint8Array): ParsedRegpickResult {
  let value: unknown;
  try {
    value = parseReviewJson(input);
  } catch {
    return { status: "invalid_json" };
  }
  if (value && typeof value === "object" && "schemaVersion" in value) {
    const version = value.schemaVersion;
    if (
      typeof version === "number" &&
      Number.isSafeInteger(version) &&
      version > 0 &&
      version !== schemaVersion
    )
      return { status: "unsupported_version", schemaVersion: version };
  }
  const result = decode(value);
  return Option.isSome(result)
    ? { status: "parsed", result: result.value }
    : { status: "invalid_result" };
}
