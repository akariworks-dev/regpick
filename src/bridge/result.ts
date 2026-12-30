import { schemaVersion } from "@/contract/resultFields.js";
import type { RegpickFailure } from "@/sdk/client.js";

type Code = "ValidationError" | "UserCancelled";

// Only failures originating in the JS adapter pass through here. Rust
// diagnostics, including structured details, go through decodeReply.
export class RequestError extends Error {
  readonly code: Code;

  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}

export function failureResult(cause: unknown): RegpickFailure {
  const code = cause instanceof RequestError ? cause.code : "RuntimeError";
  const message =
    cause instanceof Error && typeof cause.message === "string"
      ? cause.message
      : "The Regpick project worker failed.";
  return { schemaVersion, status: "error", error: { code, message } };
}
