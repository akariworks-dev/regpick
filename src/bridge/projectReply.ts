// Check machine replies against the same schemas the CLI reader uses.
// Only Rust can decide whether a reference is still applicable.
import { Schema as S } from "effect";
import { conflictFields, resourceConflict, resultSchema } from "@/contract/results.js";
import { sha256 } from "@/core/digest.js";
import { reference, replay } from "./contract.js";
import { decodeReply, failure, invalid, matches, object } from "./reply.js";
import type { ReadCommand } from "./inputs.js";
import type { ProjectRequest } from "@/sdk/project.js";

export type ProjectCall =
  | { method: "query"; input: { command: ReadCommand | "update" | "candidate"; options: unknown } }
  | { method: "plan"; input: { request: ProjectRequest } }
  | { method: "conflicts"; input: ProjectRequest }
  | { reference: { planId: string }; consent: unknown };

const report = matches(resultSchema());
const isReference = matches(reference);
const execution = matches(
  S.Union([
    S.Struct({ kind: S.Literals(["none", "offline"]), commands: S.Tuple([]) }),
    S.Struct({
      kind: S.Literal("install"),
      manager: S.String,
      commands: S.Array(S.Struct({ command: S.String, args: S.Array(S.String) })),
    }),
  ]),
);
const draft = S.Struct({
  status: S.Literal("needs_decision"),
  draftId: sha256,
  replay,
  questions: S.Array(
    S.Struct({
      id: sha256,
      component: S.String,
      source: S.String,
      path: S.String,
      issue: S.optionalKey(S.String),
      limit: S.optionalKey(S.Literals(["size", "complexity"])),
      diff: S.optionalKey(S.NullOr(S.String)),
    }),
  ),
  documents: S.optionalKey(
    S.Array(
      S.Struct({
        id: sha256,
        conflict: resourceConflict.check(
          S.makeFilter((c) => c.kind === "css-variable" || c.kind === "json-property"),
        ),
        allowLocal: S.Boolean,
        allowRegistry: S.Boolean,
        owners: S.Array(S.Struct({ id: sha256, owner: S.String })),
      }),
    ),
  ),
});
const isDraft = matches(draft);
const conflicts = matches(
  S.Struct({ version: S.Literal(1), ...conflictFields, draft: S.optionalKey(draft) }),
);

export function projectReply(bytes: Uint8Array, request: ProjectCall) {
  const reply = decodeReply(bytes);
  if ("error" in reply) return { schemaVersion: 1, status: "error", error: reply.error };
  const v = reply.value;
  if (!object(v) || typeof v.status !== "string") throw invalid();
  if ("reference" in request) {
    if (v.status === "recovery_required" || v.status === "stale") return v;
    if (v.planId !== request.reference.planId) throw invalid();
    if (
      v.status === "applied" &&
      (v.packages === "installed" || v.packages === "deferred" || v.packages === "none")
    )
      return v;
    if (v.status === "packages_failed" && failure(v.error)) return v;
  } else if (request.method === "query") {
    const command = request.input.command === "candidate" ? "update" : request.input.command;
    if (v.command === command && report(v)) return v;
  } else if (request.method === "conflicts") {
    if (conflicts(v) && (!v.draft || v.draft.replay.request.kind === request.input.kind)) return v;
  } else {
    const kind = request.input.request.kind;
    if (v.status === "stale") return v;
    if (v.status === "needs_decision") {
      if (!isDraft(v) || v.replay.request.kind !== kind) throw invalid();
      return v;
    }
    const view = v.view;
    if (object(view) && view.command === kind && report(view)) {
      if (v.status === "unchanged" || (v.status === "blocked" && kind === "track")) return v;
      if (
        v.status === "ready" &&
        isReference(v.ref) &&
        v.ref.request.kind === kind &&
        (!("planId" in view) || view.planId === v.ref.planId) &&
        execution(v.execution)
      )
        return v;
    }
  }
  throw invalid();
}
