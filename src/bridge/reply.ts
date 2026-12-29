// The machine protocol and the public CLI result format have independent
// versions. Decode only a single JSON envelope from the worker.
import { Option, Schema as S } from "effect";
import { failureFields } from "@/contract/resultFields.js";
import { decodeUtf8 } from "@/core/text.js";
import { parseUniqueJson } from "@/core/uniqueJson.js";
import type { RegpickFailure } from "@/sdk/client.js";

type Reply = { value: unknown } | { error: RegpickFailure["error"] };
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function matches<A>(schema: S.Codec<A, A>) {
  const decode = S.decodeUnknownOption(schema, { onExcessProperty: "error" });
  return (value: unknown): value is A => Option.isSome(decode(value));
}

export const failure = matches(failureFields);
export const invalid = () => new Error("Invalid Regpick worker response.");

export function decodeReply(bytes: Uint8Array): Reply {
  let reply: unknown;
  try {
    reply = parseUniqueJson(decodeUtf8(bytes).trimEnd());
  } catch {
    // Redact even a fragment of malformed output from a trusted extension.
    throw invalid();
  }
  if (!object(reply) || reply.version !== 1 || Object.keys(reply).length !== 2) throw invalid();
  if (Object.hasOwn(reply, "value")) return { value: reply.value };
  if (Object.hasOwn(reply, "error") && failure(reply.error)) return { error: reply.error };
  throw invalid();
}
