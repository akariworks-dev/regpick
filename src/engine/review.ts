import { computeHash } from "@/core/hash.js";
import type { ComponentChange, FileChange } from "@/domain/changeSet.js";
import {
  resolveUpdateFiles,
  selectUpdateScope,
  type ConflictChoice,
} from "@/domain/updateChanges.js";

export type Decision = { readonly id: string; readonly choice: ConflictChoice | "skip-component" };
export type DecisionGroup = {
  readonly ids: readonly string[];
  readonly choice: Decision["choice"];
};
export type Conflict = { id: string; component: ComponentChange; file: FileChange };

// Only the host sees the original file and component. Public questions contain
// identifiers and selected metadata. An answer must name this exact conflict.
function conflicts(scope: ComponentChange[], operation: "add" | "update"): Conflict[] {
  const result: Conflict[] = [];
  for (const component of scope.toReversed()) {
    if (!component.changed) continue;
    const previous = new Map(component.previous?.files.map((f) => [f.path, f.hash]));
    for (const file of component.files) {
      if (file.action !== "conflict") continue;
      const id = computeHash(
        JSON.stringify([
          operation === "add" ? "regpick.add.conflict.v1" : "regpick.conflict.v1",
          component.source,
          component.item.name,
          file.path,
          file.before.resolved,
          previous.get(file.path),
          file.before.hash,
          file.hash,
          file.mergeIssue,
        ]),
      );
      result.push({ id, component, file });
    }
  }
  return result;
}

// Consumers are reviewed first. Recompute the graph only for a skip, so
// ordinary file decisions cost O(files) for the entire session.
export function beginReview(
  candidates: ComponentChange[],
  roots: ComponentChange[],
  operation: "add" | "update",
) {
  let scope = selectUpdateScope(candidates, roots);
  let included = new Set(scope);
  const skipped = new Set<ComponentChange>();
  const choices = new Map<ComponentChange, Map<FileChange, ConflictChoice>>();
  const decisions: Decision[] = [];
  const questions = conflicts(scope, operation);
  const pending = new Map(questions.map((q) => [q.id, q]));
  if (pending.size !== questions.length) throw new Error("Ambiguous file conflicts.");

  function skip(component: ComponentChange) {
    skipped.add(component);
    scope = selectUpdateScope(candidates, roots, skipped);
    const before = included;
    included = new Set(scope);
    for (const [id, question] of pending) if (!included.has(question.component)) pending.delete(id);
    return [...before].filter((c) => c.changed && !included.has(c));
  }

  function decide({ id, choice }: Decision) {
    const question = pending.get(id);
    if (!question) return undefined;
    pending.delete(id);
    decisions.push({ id, choice });
    const { component, file } = question;
    const files = choices.get(component) ?? new Map<FileChange, ConflictChoice>();
    if (choice !== "skip-component") {
      files.set(file, choice);
      choices.set(component, files);
    }
    // Both add and update can introduce a new component. Declining all
    // its files also drops its consumers, orphan dependencies and packages.
    const allLocal =
      !component.previous &&
      files.size === component.files.length &&
      component.files.every((file) => files.get(file) === "local");
    if (choice === "skip-component" || allLocal) {
      return skip(component);
    }
    return [];
  }
  return {
    decide,
    keepGroup(ids: readonly string[]) {
      // Validate the entire selection before a rejection can remove a later
      // question. Record only decisions that the writer can replay in order.
      if (new Set(ids).size !== ids.length || ids.some((id) => !pending.has(id))) return undefined;
      return ids.flatMap((id) => decide({ id, choice: "local" }) ?? []);
    },
    skip(change: ComponentChange) {
      // File answers produce a new record but retain the resolved registry item.
      const component = scope.find((c) => c.item === change.item && c.source === change.source);
      if (!component) throw new Error("Cannot skip an inactive component.");
      return skip(component);
    },
    decisions,
    hasQuestions: () => pending.size > 0,
    questions: () => [...pending.values()],
    changes: () =>
      scope.map((component) => {
        const decisions = choices.get(component);
        return decisions ? resolveUpdateFiles(component, decisions) : component;
      }),
  };
}
