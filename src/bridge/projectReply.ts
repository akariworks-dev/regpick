// Check machine replies against the same schemas the CLI reader uses.
// Only Rust can decide whether a reference is still applicable.
import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { failureFields, mergeIssue } from "@/contract/resultFields.js";
import { conflictFields, resourceConflict, resultSchema } from "@/contract/results.js";
import { sha256 } from "@/contract/digest.js";
import { reference, replay } from "./contract.js";
import { decodeReply, invalid, matches } from "./reply.js";
import type { ReadCommand } from "./inputs.js";
import type {
  ProjectDecision,
  ProjectSelection,
  ProjectReference,
  ProjectRequest,
  WriteConsent,
} from "@/sdk/project.js";

type PlanInput = {
  request: ProjectRequest;
  answers?: readonly ProjectDecision[];
  resume?: { draftId: string; answers: readonly ProjectSelection[] };
};

export type ProjectCall =
  | { method: "query"; input: { command: ReadCommand | "update" | "candidate"; options: unknown } }
  | { method: "plan"; input: PlanInput }
  | { method: "conflicts"; input: ProjectRequest }
  | { reference: ProjectReference; consent: WriteConsent };

const view = resultSchema();
const report = matches(view);
const name = S.NonEmptyString.check(S.isTrimmed());
const execution = S.Union([
  S.Struct({ kind: S.Literals(["none", "offline"]), commands: S.Tuple([]) }),
  S.Struct({
    kind: S.Literal("install"),
    manager: name,
    commands: S.NonEmptyArray(S.Struct({ command: name, args: S.Array(S.String) })),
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
      issue: S.optionalKey(mergeIssue),
      diff: S.optionalKey(S.NullOr(S.String)),
    }),
  ),
  documents: S.optionalKey(
    S.NonEmptyArray(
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
}).check(
  S.makeFilter((v) =>
    v.documents
      ? v.questions.length === 0 && v.replay.request.reviewDocuments === true
      : v.questions.length > 0,
  ),
);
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

// Preserve the ordered prefix from the previous draft, then consume the new
// choices in one pass. A local group can deactivate later entries in that
// same group. Only the engine can recalculate which files are still active.
function sameReplay(returned: Pick<ProjectReference, "request" | "answers">, input: PlanInput) {
  if (!isDeepStrictEqual(returned.request, input.request)) return false;
  let index = 0;
  function consume(id: string, choice: ProjectDecision["choice"]) {
    const next = returned.answers[index];
    if (next?.id !== id || next.choice !== choice) return false;
    index++;
    return true;
  }
  for (const prior of input.answers ?? []) if (!consume(prior.id, prior.choice)) return false;
  for (const answer of input.resume?.answers ?? []) {
    if (answer.id !== undefined) {
      if (!consume(answer.id, answer.choice)) return false;
    } else {
      for (const [i, id] of answer.ids.entries())
        if (!consume(id, answer.choice) && (i === 0 || answer.choice !== "local")) return false;
    }
  }
  return index === returned.answers.length;
}

function supportsPackages(request: ProjectRequest) {
  return request.kind === "add" || request.kind === "update";
}

// Project plans are a narrower contract than CLI previews. Candidate
// evidence and compiler output can only arrive through read-only queries.
function matchesView(
  value: typeof view.Type,
  command: ProjectRequest["kind"],
  status: "ready" | "unchanged" | "blocked",
) {
  if (!("command" in value) || value.command !== command) return false;
  switch (value.command) {
    case "track":
      return (
        value.status ===
        { blocked: "unverified", unchanged: "already_tracked", ready: "ready" }[status]
      );
    case "remove":
      return status === "ready";
    case "add":
    case "update":
      if (
        status === "blocked" ||
        value.typecheck ||
        (value.reason !== undefined) !== (status === "unchanged")
      )
        return false;
      if (value.command === "add") return true;
      if (value.candidateId || value.externalDependencies) return false;
      return status === "ready"
        ? value.status === "updates_available"
        : value.status === "up_to_date" && !value.planId;
    default:
      return false;
  }
}

export function projectReply(bytes: Uint8Array, request: ProjectCall, offline = false) {
  const reply = decodeReply(bytes);
  if ("error" in reply) return { schemaVersion: 1, status: "error", error: reply.error };
  const v = reply.value;
  if ("reference" in request) {
    if (!receipt(v)) throw invalid();
    if (!("planId" in v)) return v;
    if (v.planId !== request.reference.planId) throw invalid();
    if (v.status === "applied" && v.packages === "none") return v;
    if (!supportsPackages(request.reference.request)) throw invalid();
    if (v.status === "applied" && v.packages === "deferred") {
      if (!offline) throw invalid();
    } else if (offline || request.consent.packages !== "allow") throw invalid();
    return v;
  } else if (request.method === "query") {
    const command = request.input.command;
    if (!report(v) || !("command" in v)) throw invalid();
    if (v.command === "update") {
      if (command === "candidate") {
        if (
          !v.candidateId ||
          !v.externalDependencies ||
          !v.scope ||
          v.planId ||
          v.reason === "no_components"
        )
          throw invalid();
        return v;
      }
      if (v.candidateId || v.externalDependencies) throw invalid();
    }
    if (v.command === command) return v;
  } else if (request.method === "conflicts") {
    if (conflicts(v) && (!v.draft || sameReplay(v.draft.replay, { request: request.input })))
      return v;
  } else if (plan(v)) {
    const operation = request.input.request;
    if (v.status === "stale") {
      if (!request.input.resume) throw invalid();
      return v;
    }
    if (v.status === "needs_decision") {
      if (!sameReplay(v.replay, request.input)) throw invalid();
      return v;
    }
    if (!matchesView(v.view, operation.kind, v.status)) throw invalid();
    if (v.status === "ready") {
      if (!sameReplay(v.ref, request.input)) throw invalid();
      if ("command" in v.view && v.view.command === "update" && v.view.planId !== v.ref.planId)
        throw invalid();
      if (
        v.execution.kind !== "none" &&
        (!supportsPackages(operation) || (v.execution.kind === "offline") !== offline)
      )
        throw invalid();
    }
    return v;
  }
  throw invalid();
}
