import { Effect } from "effect";
import { ValidationError } from "@/core/errors.js";
import type { Conflict, Decision } from "@/engine/review.js";
import { fileDiff } from "@/workflows/diff.js";
import { fingerprint } from "./approval.js";
import { openReview, type InstallationInput } from "./installation.js";
import type { Operation } from "./contract.js";
import { loadAdd } from "./add.js";
import { loadUpdate } from "./update.js";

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
    const draftId = () =>
      fingerprint({
        format: kind === "add" ? "regpick.add.draft.v1" : "regpick.draft.v1",
        ...(session.kind === "add" && { skipped: session.skippedInputs }),
        options,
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
    const { kind } = request;
    const started = yield* startReview(request, input);
    if ("reason" in started) {
      if (resume || previousAnswers.length) return { status: "stale" } as const;
      return { status: "unchanged", kind, pending: started } as const;
    }
    const { review, draftId } = started;
    if (!review.restore(previousAnswers)) return { status: "stale" } as const;
    if (resume) {
      if (draftId() !== resume.draftId) return { status: "stale" } as const;
      for (const answer of resume.answers) yield* review.answer(answer);
    }
    const remaining = review.questions();
    if (remaining.length) {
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
        request,
        draftId: draftId(),
        answers: review.decisions,
        questions,
      } as const;
    }
    const pending = yield* review.finish();
    if ("reason" in pending) return { status: "unchanged", kind, pending } as const;
    if (pending.stage !== "reviewed")
      return yield* new ValidationError({ message: "Candidates are read-only." });
    return {
      status: "ready",
      kind,
      pending,
      planId: pending.planId,
      answers: review.decisions,
    } as const;
  });
