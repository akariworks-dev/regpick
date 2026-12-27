import { ValidationError } from "@/core/errors.js";
import { conflictGuidance, describeFile } from "./merge.js";
import { Effect } from "effect";
import { ConfigTag } from "@/configuration/port.js";
import { computeHash } from "@/core/hash.js";
import { documentQuestions } from "./documents.js";
import type { ComponentChange } from "@/domain/changeSet.js";
import type { InstallationPlan } from "@/engine/operationPlan.js";
import { beginReview, type Decision, type DecisionGroup } from "@/engine/review.js";
import { noChanges, planInstallation, proposeInstallation } from "./changes.js";
import type { UpdateIntent } from "@/domain/models/intent.js";
import type { ProjectState } from "@/domain/models/state.js";
import type {
  ApprovalScope,
  CandidateReview,
  Installation,
  PreparedInstallation,
  UnpreparedInstallation,
} from "./changes.js";
import { ProjectInputs } from "@/adapters/fs/snapshot.js";
import { installationPlanId } from "./approval.js";
import { checkPackageTargets, preparePackages } from "./packages.js";

export type InstallationInput = Pick<
  UpdateIntent["flags"],
  | "cwd"
  | "components"
  | "registry"
  | "exclude"
  | "candidate"
  | "merge"
  | "overwrite"
  | "portable"
  | "saveBase"
  | "offline"
  | "noInstall"
  | "diff"
>;

type Session = {
  candidates: ComponentChange[];
  selectedRoots: ComponentChange[];
  previous: ProjectState;
  lockHash: string | null;
} & (
  | (Extract<ApprovalScope, { kind: "add" }> & { skipped: string[] })
  | { kind: "update"; candidate?: CandidateReview }
);

export const inspectSelection = (cwd: string, previous: ProjectState, scope: ComponentChange[]) =>
  Effect.gen(function* () {
    const selection = yield* proposeInstallation(cwd, previous, scope);
    const questions = yield* documentQuestions(cwd, selection.resources);
    const documents = questions.map((question) => ({
      ...question,
      allowLocal: question.conflict.reason !== "differing_requirements",
      allowRegistry: question.incoming !== undefined,
      owners: question.conflict.owners.flatMap((owner) => {
        const change = selection.proposal.changedOwners.get(owner);
        const id = computeHash(JSON.stringify(["regpick.skip.v1", question.id, owner]));
        return change ? [{ id, owner, change }] : [];
      }),
    }));
    return { ...selection, documents };
  });

export type MemberQuestion = Effect.Success<
  ReturnType<typeof inspectSelection>
>["documents"][number];

// Bind answers, scope and approval to the same snapshot. A candidate is
// preview-only and never has a write ID.
export function openReview(
  flags: InstallationInput,
  session: Session,
  roots = session.selectedRoots,
) {
  const review = beginReview(session.candidates, roots, session.kind);
  // Resolve file questions first. Skipping an owner changes the dependency
  // graph and invalidates every earlier answer about shared documents.
  let members: Map<string, MemberQuestion> | undefined;
  const answers = new Map<string, "local" | "registry">();
  const documents = () =>
    Effect.gen(function* () {
      if (!members) {
        const current = review.changes();
        const affected = current.some(
          ({ changed, record, previous }) =>
            changed &&
            (record.cssVariables?.length ||
              record.jsonProperties?.length ||
              previous?.cssVariables?.length ||
              previous?.jsonProperties?.length),
        );
        const questions = affected
          ? (yield* inspectSelection(flags.cwd, session.previous, current)).documents
          : [];
        members = new Map(questions.map((q) => [q.id, q]));
      }
      return [...members.values()];
    });

  function decide(decision: Decision) {
    if (!members) return review.decide(decision);
    const { id, choice } = decision;
    if (choice === "skip-component") {
      for (const question of members.values()) {
        const skipped = question.owners.find((o) => o.id === id);
        if (!skipped) continue;
        review.decisions.push(decision);
        members = undefined;
        answers.clear();
        return review.skip(skipped.change);
      }
      return;
    }
    const question = members.get(id);
    if (!question) return;
    if (choice === "local" ? !question.allowLocal : !question.allowRegistry)
      return new ValidationError({ message: "Unavailable document conflict answer." });
    members.delete(id);
    answers.set(id, choice);
    review.decisions.push(decision);
    return [];
  }
  function decideGroup({ ids, choice }: DecisionGroup) {
    if (!members && choice === "local") return review.keepGroup(ids);
    const removed: ComponentChange[] = [];
    for (const id of ids) {
      const result = decide({ id, choice });
      if (!result || result instanceof ValidationError) return result;
      removed.push(...result);
    }
    return removed;
  }
  const answer = (decision: Decision | DecisionGroup) =>
    Effect.gen(function* () {
      const removed = "ids" in decision ? decideGroup(decision) : decide(decision);
      if (removed instanceof ValidationError) return yield* removed;
      if (!removed)
        return yield* new ValidationError({
          message: "Unknown, duplicate or inactive conflict answer.",
        });
      return removed;
    });
  const restore = (previous: readonly Decision[], includeDocuments: boolean) =>
    Effect.gen(function* () {
      for (const decision of previous) {
        if (includeDocuments && !review.hasQuestions() && !members) yield* documents();
        const removed = decide(decision);
        if (!removed || removed instanceof ValidationError) return false;
      }
      return true;
    });
  const draft = () =>
    Effect.gen(function* () {
      const { cwd } = flags;
      const scope = review.changes();
      const skipped = session.kind === "add" ? session.skipped : [];
      if (!scope.some((change) => change.changed)) {
        const reason = session.kind === "add" && scope.length ? "no_updates" : "no_selection";
        return yield* noChanges(reason, { cwd, lockHash: session.lockHash, skipped, bases: scope });
      }
      const data = yield* planInstallation(
        cwd,
        session.previous,
        session.lockHash,
        scope,
        skipped,
        answers,
      );
      if (flags.noInstall) yield* checkPackageTargets(cwd, data.targets);
      return {
        ...data,
        stage: "unprepared",
        decisions: [...review.decisions],
        scope:
          session.kind === "add" ? { kind: "add", registry: session.registry } : { kind: "update" },
      } satisfies UnpreparedInstallation;
    });

  const finish = () =>
    Effect.gen(function* () {
      const pending = yield* draft();
      if ("reason" in pending) return pending;
      if (session.kind === "update" && session.candidate)
        return {
          ...pending,
          stage: "candidate",
          candidate: session.candidate,
        } satisfies Installation;
      return yield* prepareExecution(pending, flags);
    });
  return {
    questions: review.questions,
    changes: review.changes,
    decisions: review.decisions,
    restore,
    answer,
    documents,
    draft,
    finish,
  };
}

export const checkInstallation = Effect.fnUntraced(function* (pending: Installation) {
  if (pending.stage === "candidate" || pending.candidate)
    return yield* new ValidationError({ message: "Candidates are read-only." });
  const conflicts = pending.changes.flatMap((change) =>
    change.files.filter((file) => file.action === "conflict"),
  );
  if (conflicts.length)
    return yield* new ValidationError({
      message: `Local changes or untracked files conflict with registry files: ${conflicts.map(describeFile).join(", ")}. ${conflictGuidance(conflicts)} Use --overwrite only to discard the conflicting local versions.`,
    });
  return pending;
});

export const prepareExecution = Effect.fnUntraced(function* (
  { scope, decisions, ...draft }: UnpreparedInstallation,
  flags: InstallationInput,
) {
  const plan = {
    ...draft,
    command: scope.kind,
    allowOutside: (yield* ConfigTag).install.allowOutsideProject,
    saveBase: !!flags.saveBase,
    packageExecution: yield* preparePackages(draft.packages, flags, draft.targets),
    inputs: yield* (yield* ProjectInputs).snapshot,
  } satisfies InstallationPlan & typeof draft;
  const planId = yield* installationPlanId(flags, plan, decisions, scope);
  return { ...plan, stage: "reviewed", planId } satisfies PreparedInstallation;
});
