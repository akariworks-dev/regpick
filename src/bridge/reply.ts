// The machine protocol and the public CLI result format have independent
// versions. Decode only a single JSON envelope from the worker.
import { appErrorKinds } from "@/core/errors.js";
import { decodeUtf8 } from "@/core/text.js";
import { parseUniqueJson } from "@/core/uniqueJson.js";
import type { RegpickFailure } from "@/sdk/client.js";

type Reply = { value: unknown } | { error: RegpickFailure["error"] };
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const failure = (value: unknown): value is RegpickFailure["error"] =>
  object(value) &&
  typeof value.message === "string" &&
  appErrorKinds.some((code) => code === value.code);
const invalid = () => new Error("Invalid Regpick worker response.");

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

export type Method = "query" | "plan" | "conflicts";

// Check the response discriminators before exposing a typed SDK result.
// Only the Rust writer can decide whether a reference is still applicable.
export function projectReply(bytes: Uint8Array, expected: Method | { planId: string }) {
  const reply = decodeReply(bytes);
  if ("error" in reply) return { schemaVersion: 1, status: "error", error: reply.error };
  const v = reply.value;
  if (!object(v) || typeof v.status !== "string") throw invalid();
  if (typeof expected === "object") {
    if (v.status === "recovery_required" || v.status === "stale") return v;
    if (v.planId !== expected.planId) throw invalid();
    if (
      v.status === "applied" &&
      (v.packages === "installed" || v.packages === "deferred" || v.packages === "none")
    )
      return v;
    if (v.status === "packages_failed" && failure(v.error)) return v;
  } else if (expected === "query") {
    if (v.schemaVersion === 1 && typeof v.command === "string") return v;
  } else if (expected === "conflicts") {
    if (v.version === 1 && Array.isArray(v.conflicts)) return v;
  } else {
    if (v.status === "stale") return v;
    if (
      v.status === "needs_decision" &&
      object(v.replay) &&
      v.replay.version === 1 &&
      typeof v.draftId === "string" &&
      Array.isArray(v.questions)
    )
      return v;
    if (object(v.view) && v.view.schemaVersion === 1) {
      if (v.status === "blocked" || v.status === "unchanged") return v;
      if (
        v.status === "ready" &&
        object(v.ref) &&
        v.ref.version === 1 &&
        typeof v.ref.planId === "string" &&
        object(v.execution)
      )
        return v;
    }
  }
  throw invalid();
}
