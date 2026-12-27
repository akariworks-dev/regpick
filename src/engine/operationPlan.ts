import { ValidationError } from "@/core/errors.js";
import { computeHash } from "@/core/hash.js";
import type { ComponentChange, FileMutation, Snapshot } from "@/domain/changeSet.js";
import type { FileBackup, ProjectState } from "@/domain/models/state.js";
import type { InputSnapshot, PlannedPackages } from "@/domain/models/plan.js";
import type { CssVariableChange, JsonPropertyChange } from "@/domain/models/preview.js";

type Target = {
  readonly id: string;
  readonly path: string;
  readonly before: Readonly<Snapshot>;
};
type Document = {
  readonly resource: "stylesheet" | "json";
  readonly changes: readonly (CssVariableChange | JsonPropertyChange)[];
};
export type DocumentTarget = Target & Document & { readonly content?: string };
type Check = { readonly kind: "check"; readonly after: string | null };
type Write = { readonly kind: "write"; readonly content: string; readonly after: string };
type Source = { readonly resource: "file" };
export type TargetOperation = Target & (Source | Document) & (Check | Write);
export type Deletion = {
  readonly kind: "delete";
  readonly path: string;
  readonly resolved: string;
  readonly before: string;
  readonly mode: number;
};

// A plan describes one transition. The executor receives the same targets,
// dependency commands and next state that were included in the approval.
type Transition = {
  readonly cwd: string;
  readonly lockHash: string | null;
  readonly inputs: InputSnapshot;
  readonly next: ProjectState;
};
export type InstallationPlan = Transition & {
  readonly command: "add" | "update";
  readonly targets: readonly TargetOperation[];
  readonly bases: readonly ComponentChange[];
  readonly packageExecution: PlannedPackages;
  readonly saveBase: boolean;
  readonly allowOutside: boolean;
};
export type RemovalPlan = Transition & {
  readonly command: "remove";
  readonly targets: readonly (TargetOperation & Document)[];
  readonly deletions: readonly Deletion[];
};
export type TrackingPlan = Transition & {
  readonly command: "track";
  readonly changes: readonly ComponentChange[];
  readonly targets: readonly (TargetOperation & Check)[];
};
export type OperationPlan = InstallationPlan | RemovalPlan | TrackingPlan;

function check({ id, path, before }: Target) {
  return { kind: "check", id, path, before: { ...before }, after: before.hash } as const;
}

function target(input: Target, content?: string): Target & (Check | Write) {
  if (content === undefined) return check(input);
  const { id, path, before } = input;
  return { kind: "write", id, path, before: { ...before }, content, after: computeHash(content) };
}

// Editors coalesce all member edits into one checked document.
export function documentTargets(documents: readonly DocumentTarget[]) {
  return documents.map((doc) => ({
    ...target(doc, doc.content),
    resource: doc.resource,
    changes: doc.changes,
  }));
}

export function installationTargets(
  scope: readonly ComponentChange[],
  mutations: ReadonlyMap<string, FileMutation>,
  documents: readonly DocumentTarget[],
): TargetOperation[] {
  const sources = scope.flatMap(({ files }) =>
    files.map((file) => ({
      ...target(file, mutations.get(file.id)?.content),
      resource: "file" as const,
    })),
  );
  return [...sources, ...documentTargets(documents)];
}

export const sourceWrites = (targets: readonly TargetOperation[]) =>
  targets.filter(
    (op): op is Target & Source & Write => op.kind === "write" && op.resource === "file",
  );

export function trackingTargets(
  candidates: readonly ComponentChange[],
  targets: readonly TargetOperation[],
): TrackingPlan["targets"] | ValidationError {
  const checks: (TargetOperation & Check)[] = candidates.flatMap(({ files }) =>
    files.map((file) => ({ ...check(file), resource: "file" as const })),
  );
  for (const op of targets) {
    if (op.resource === "file") continue;
    if (op.kind !== "check")
      return new ValidationError({
        message: `Tracking requires matching ${op.resource === "json" ? "jsonProperties" : "cssVars"} in the working tree. Review add --diff first.`,
      });
    checks.push(op);
  }
  return checks;
}

export function deletionBackups(plan: RemovalPlan): FileBackup[] {
  return plan.deletions.map(({ path, before, mode }) => ({ path, before, mode, after: null }));
}
