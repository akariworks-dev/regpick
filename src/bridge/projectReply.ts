// Check machine replies against the same schemas the CLI reader uses.
// Only Rust can decide whether a reference is still applicable.
import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { failureFields } from "@/contract/resultFields.js";
import { conflictFields, resourceConflict, resultSchema } from "@/contract/results.js";
import { sha256 } from "@/core/digest.js";
import { reference, replay } from "./contract.js";
import { decodeReply, invalid, matches } from "./reply.js";
import type { ReadCommand } from "./inputs.js";
import type { ProjectRequest } from "@/sdk/project.js";

export type ProjectCall =
  | { method: "query"; input: { command: ReadCommand | "update" | "candidate"; options: unknown } }
  | { method: "plan"; input: { request: ProjectRequest } }
  | { method: "conflicts"; input: ProjectRequest }
  | { reference: { planId: string }; consent: unknown };

const view = resultSchema();
const report = matches(view);
const execution = S.Union([
  S.Struct({ kind: S.Literals(["none", "offline"]), commands: S.Tuple([]) }),
  S.Struct({
    kind: S.Literal("install"),
    manager: S.String,
    commands: S.Array(S.Struct({ command: S.String, args: S.Array(S.String) })),
  }),
]);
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
const stale = S.Struct({ status: S.Literal("stale") });
const plan = matches(
  S.Union([
    stale,
    draft,
    S.Struct({ status: S.Literals(["unchanged", "blocked"]), view }),
    S.Struct({ status: S.Literal("ready"), ref: reference, view, execution }),
  ]),
);
const receipt = matches(
  S.Union([
    stale,
    S.Struct({ status: S.Literal("recovery_required") }),
    S.Struct({ status: S.Literal("packages_failed"), planId: sha256, error: failureFields }),
    S.Struct({
      status: S.Literal("applied"),
      planId: sha256,
      packages: S.Literals(["installed", "deferred", "none"]),
    }),
  ]),
);
const conflicts = matches(
  S.Struct({ version: S.Literal(1), ...conflictFields, draft: S.optionalKey(draft) }),
);

export function projectReply(bytes: Uint8Array, request: ProjectCall) {
  const reply = decodeReply(bytes);
  if ("error" in reply) return { schemaVersion: 1, status: "error", error: reply.error };
  const v = reply.value;
  if ("reference" in request) {
    if (receipt(v) && (!("planId" in v) || v.planId === request.reference.planId)) return v;
  } else if (request.method === "query") {
    const command = request.input.command === "candidate" ? "update" : request.input.command;
    if (report(v) && "command" in v && v.command === command) return v;
  } else if (request.method === "conflicts") {
    if (conflicts(v) && (!v.draft || isDeepStrictEqual(v.draft.replay.request, request.input)))
      return v;
  } else if (plan(v)) {
    const operation = request.input.request;
    if (v.status === "stale") return v;
    // The Rust worker echoes the caller's full operation, including explicit
    // false options. Compare arrays in order and objects by field name.
    if (v.status === "needs_decision") {
      if (!isDeepStrictEqual(v.replay.request, operation)) throw invalid();
      return v;
    }
    if (!("command" in v.view) || v.view.command !== operation.kind) throw invalid();
    if (v.status === "blocked" && operation.kind !== "track") throw invalid();
    if (
      v.status === "ready" &&
      (!isDeepStrictEqual(v.ref.request, operation) ||
        ("planId" in v.view && v.view.planId !== v.ref.planId))
    )
      throw invalid();
    return v;
  }
  throw invalid();
}
