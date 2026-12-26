import type { NetworkError } from "@/core/errors.js";
import type { Effect } from "effect";

export interface HttpPort {
  getJson<T = unknown>(url: string, timeoutMs?: number): Effect.Effect<T, NetworkError>;
  getText(url: string, timeoutMs?: number): Effect.Effect<string, NetworkError>;
}
