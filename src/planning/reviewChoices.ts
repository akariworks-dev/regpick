import { Effect } from "effect";
import { ValidationError, type AppError } from "@/core/errors.js";
import type { ComponentChange } from "@/domain/changeSet.js";
import type { Conflict, Decision, DecisionGroup } from "@/engine/review.js";
import type { openReview } from "./installation.js";

type Review = ReturnType<typeof openReview>;
export type FileQuestion = Conflict;
export type DocumentQuestion = Effect.Success<ReturnType<Review["documents"]>>[number];

export type ReviewChoices<R> = {
  roots?: (updates: readonly ComponentChange[]) => Effect.Effect<ComponentChange[], AppError, R>;
  files?: {
    choose: (
      question: FileQuestion,
      remaining: number,
    ) => Effect.Effect<Decision["choice"] | "group", AppError, R>;
    group: (
      questions: readonly FileQuestion[],
    ) => Effect.Effect<DecisionGroup | undefined, AppError, R>;
  };
  document?: (
    question: DocumentQuestion,
  ) => Effect.Effect<"local" | "registry" | { skip: string }, AppError, R>;
  skipped: (removed: readonly ComponentChange[]) => Effect.Effect<void, never, R>;
};

const reviewFiles = <R>(review: Review, choices: ReviewChoices<R>) =>
  Effect.gen(function* () {
    if (!choices.files) return;
    // Keep individual answers linear. Groups and skips invalidate the queue.
    let pending = review.questions().reverse();
    while (pending.length) {
      const question = pending.pop()!;
      const choice = yield* choices.files.choose(question, pending.length + 1);
      const decision =
        choice === "group"
          ? yield* choices.files.group(review.questions())
          : { id: question.id, choice };
      const removed = decision ? yield* review.answer(decision) : [];
      if (choice === "group" || removed.length) pending = review.questions().reverse();
      if (removed.length) yield* choices.skipped(removed);
    }
  });

const reviewDocuments = <R>(review: Review, choices: ReviewChoices<R>) =>
  Effect.gen(function* () {
    if (!choices.document) return;
    while (true) {
      const questions = yield* review.documents();
      if (!questions.length) return;
      for (const question of questions) {
        const choice = yield* choices.document(question);
        if (typeof choice === "object") {
          const skipped = question.owners.find(({ owner }) => owner === choice.skip);
          if (!skipped) return yield* new ValidationError({ message: "Inactive document owner." });
          yield* choices.skipped(
            yield* review.answer({ id: skipped.id, choice: "skip-component" }),
          );
          break;
        }
        yield* review.answer({ id: question.id, choice });
      }
    }
  });

export const collectDecisions = <R>(review: Review, choices: ReviewChoices<R>) =>
  Effect.andThen(reviewFiles(review, choices), () => reviewDocuments(review, choices));
