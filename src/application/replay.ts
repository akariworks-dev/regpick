import { configIdentity } from "@/configuration/identity.js";
import { ConfigTag } from "@/configuration/port.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import type { Conflict, Decision } from "@/engine/review.js";
import { validateUpdateSelection } from "@/domain/selection.js";
import { fileDiff } from "@/planning/diff.js";
import { fingerprint } from "@/planning/approval.js";
import {
  openReview,
  type MemberQuestion,
  type InstallationInput,
} from "@/planning/installation.js";
import type { Operation } from "./contract.js";
import { loadAdd } from "@/planning/add.js";
import { loadUpdate } from "@/planning/update.js";

export type Resume = {
  draftId: string;
  answers: readonly Decision[];
};

export function fileQuestion({ id, component, file }: Conflict) {
  return {
    id,
    component: component.item.name,
    source: component.source,
    path: file.path,
    ...(file.mergeIssue && { issue: file.mergeIssue }),
  };
}

// Do not return private values, whole documents or executable changes to a host.
export function documentQuestion({
  id,
  conflict,
  allowLocal,
  allowRegistry,
  owners,
}: MemberQuestion) {
  return {
    id,
    conflict,
    allowLocal,
    allowRegistry,
    owners: owners.map(({ id, owner }) => ({ id, owner })),
  };
}

export const startReview = (
  request: Extract<Operation, { kind: "add" | "update" }>,
  input: InstallationInput,
) =>
  Effect.gen(function* () {
    const { kind } = request;
    const { diff: _diff, ...options } = input;
    const session =
      kind === "update"
        ? yield* loadUpdate(input)
        : yield* loadAdd({ source: request.registry, flags: input });
    if ("reason" in session) return session;
    const review = openReview(input, session);
    // A file answer can survive a package repair. Bind the effective
    // configuration here and the complete original bytes on the write plan.
    // Extra checks in reviewConflicts must not change the draft identifier.
    const { files, configSources, locations, probes, modules } = yield* (yield* ProjectInputs)
      .snapshot;
    const settings = new Set(configSources);
    const inputs = {
      config: configIdentity(yield* ConfigTag),
      sources: Object.fromEntries(Object.entries(files).filter(([file]) => !settings.has(file))),
      locations,
      probes,
      modules,
    };
    const draftId = (documents: readonly MemberQuestion[]) =>
      fingerprint({
        inputs,
        format: kind === "add" ? "regpick.add.draft.v1" : "regpick.draft.v1",
        options,
        reviewDocuments: !!request.reviewDocuments,
        members: documents.map((question) => question.id),
        answers: review.decisions,
        previous: session.lockHash,
        candidates: session.candidates.map((c) => ({
          source: c.source,
          record: c.record,
          detached: c.detached,
          files: c.files.map((f) => [f.path, f.before, f.hash, f.action, f.mergeIssue]),
        })),
      });
    return { session, review, draftId };
  });

// Rebuild the graph from trusted inputs on every call. Nothing returned by
// the UI can supply a file, command, package declaration or registry item.
export const replayInstallation = (
  request: Extract<Operation, { kind: "add" | "update" }>,
  input: InstallationInput,
  previousAnswers: readonly Decision[],
  resume?: Resume,
) =>
  Effect.gen(function* () {
    const started = yield* startReview(request, input);
    if ("reason" in started) {
      if (resume || previousAnswers.length) return { status: "stale" } as const;
      return { status: "unchanged", pending: started } as const;
    }
    const { review, draftId } = started;
    const includeDocuments = !!request.reviewDocuments;
    if (!(yield* review.restore(previousAnswers, includeDocuments)))
      return { status: "stale" } as const;
    const activeDocuments = () =>
      includeDocuments && !review.questions().length ? review.documents() : Effect.succeed([]);
    if (resume) {
      if (draftId(yield* activeDocuments()) !== resume.draftId) return { status: "stale" } as const;
      for (const answer of resume.answers) yield* review.answer(answer);
    }
    const remaining = review.questions();
    const documents = yield* activeDocuments();
    if (remaining.length || documents.length) {
      const questions = yield* Effect.forEach(remaining, (question) =>
        Effect.gen(function* () {
          return {
            ...fileQuestion(question),
            ...(input.diff && { diff: yield* fileDiff(question.file) }),
          };
        }),
      );
      return {
        status: "needs_decision",
        draftId: draftId(documents),
        ...(documents.length && { documents: documents.map(documentQuestion) }),
        answers: review.decisions,
        questions,
      } as const;
    }
    const pending = yield* review.finish();
    if ("reason" in pending) return { status: "unchanged", pending } as const;
    if (pending.stage !== "reviewed")
      return yield* new ValidationError({ message: "Candidates are read-only." });
    return { status: "ready", pending, answers: review.decisions } as const;
  });

export function installationInput(
  context: { cwd: string; offline: boolean },
  request: {
    registry?: string;
    components?: readonly string[];
    exclude?: readonly string[];
    merge?: boolean;
    overwrite?: boolean;
    portable?: boolean;
    saveBase?: boolean;
  },
  diff = false,
): InstallationInput {
  const components = [...new Set(request.components)];
  const exclude = [...new Set(request.exclude)];
  validateUpdateSelection(components, exclude, request);
  return {
    cwd: context.cwd,
    offline: context.offline,
    registry: request.registry,
    components,
    exclude,
    merge: request.merge,
    overwrite: request.overwrite,
    portable: request.portable,
    saveBase: !!(request.saveBase || request.merge || request.portable),
    diff,
  };
}
