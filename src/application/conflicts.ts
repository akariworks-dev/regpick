import { Effect } from "effect";
import { proposedOwners } from "@/domain/resources.js";
import { installationPackages } from "@/planning/changes.js";
import type { ConflictReview, ResourceConflict } from "@/sdk/project.js";
import type { Operation } from "./contract.js";
import { inspectSelection, type InstallationInput } from "@/planning/installation.js";
import { documentQuestion, fileQuestion, startReview } from "./replay.js";

// Inspect the proposed selection before file answers prune any dependencies.
// No file action, executable command or approval is produced by this pass.
export const collectConflicts = (
  request: Extract<Operation, { kind: "add" | "update" }>,
  input: InstallationInput,
) =>
  Effect.gen(function* () {
    const conflicts: ResourceConflict[] = [];
    const counts = { file: 0, "css-variable": 0, "json-property": 0, package: 0 };
    const empty = {
      status: "reviewed",
      version: 1,
      total: 0,
      counts,
      conflicts,
      unverifiedPackages: [],
    } as const;
    const started = yield* startReview(request, input);
    if ("reason" in started) return empty;
    const { session, review, draftId } = started;
    const changes = review.changes().filter((change) => change.changed);
    if (!changes.length) return empty;
    const questions = review.questions();
    for (const { id, component, file } of questions)
      conflicts.push({
        kind: "file",
        id,
        component: component.item.name,
        path: file.path,
        reason: file.mergeIssue ?? "local",
      });

    const selection = yield* inspectSelection(input.cwd, session.previous, changes);
    const { resources } = selection;
    conflicts.push(...selection.documents.map(({ conflict }) => conflict));
    const documents = request.reviewDocuments && !questions.length ? selection.documents : [];
    const packages = yield* installationPackages(input.cwd, selection);
    for (const { package: name, reason } of packages.conflicts)
      if (reason !== "unverified")
        conflicts.push({
          kind: "package",
          name,
          reason,
          owners: proposedOwners(resources.packages.get(name)!),
        });
    for (const conflict of conflicts) counts[conflict.kind]++;
    return {
      ...empty,
      total: conflicts.length,
      unverifiedPackages: packages.unverified.map((issue) => issue.package),
      ...((questions.length || documents.length) && {
        draft: {
          status: "needs_decision",
          draftId: draftId(documents),
          ...(documents.length && { documents: documents.map(documentQuestion) }),
          replay: { version: 1, request, answers: [] },
          questions: questions.map(fileQuestion),
        },
      }),
    } as const satisfies ConflictReview;
  });
