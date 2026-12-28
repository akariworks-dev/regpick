import { Context, Effect } from "effect";
import type { BaseReader } from "./bases.js";
import type { ComponentChange, FileChange } from "@/domain/changeSet.js";
import type { MergeIssue, MergeLocations } from "@/domain/merge.js";
import { readPlannedFile } from "./diff.js";

// Only a terminal review supplies this per-command index. Locations are
// presentation data, outside the write plan and the strict v1 result.
export const mergeLocations = Context.Reference<Map<string, MergeLocations> | undefined>(
  "regpick/merge/locations",
  { defaultValue: () => undefined },
);

// Conflict prompts can run before competing owners have been resolved.
export type MergeOwner = { source: string } & ({ name: string } | { item: { name: string } });
export function mergeKey(component: MergeOwner, path: string) {
  return JSON.stringify([
    component.source,
    "item" in component ? component.item.name : component.name,
    path,
  ]);
}

const reasons: Record<MergeIssue, string> = {
  untracked: "file was never tracked",
  deleted: "file was deleted locally",
  missing_base: "no verified merge base",
  unsupported: "expected UTF-8 text",
  too_large: "merge limit exceeded",
  overlap: "overlapping edits",
};

const guidance: Record<MergeIssue | "local", string> = {
  local:
    "Review both versions with --diff. For updates, try --merge --diff to check for independent edits.",
  missing_base: "Run regpick doctor --bases and recover the verified originals before merging.",
  overlap: "Compare the overlapping edits with --diff and reconcile them manually.",
  untracked: "Check who owns each untracked file before replacing it.",
  deleted: "Confirm whether the local deletion was intentional before restoring the file.",
  unsupported: "Compare the original and incoming files with a tool that supports their encoding.",
  too_large: "Review files above the merge limit separately.",
};

// A single operation may need several remedies. Show each one once.
export function conflictGuidance(
  files: readonly { mergeIssue?: MergeIssue }[],
  overlap = guidance.overlap,
) {
  const hints = new Set(
    files.map(({ mergeIssue }) =>
      mergeIssue === "overlap" ? overlap : guidance[mergeIssue ?? "local"],
    ),
  );
  return [...hints].join(" ");
}

export function describeFile(file: { path: string; mergeIssue?: MergeIssue }) {
  return file.mergeIssue ? `${file.path} (${reasons[file.mergeIssue]})` : file.path;
}

export const mergeUpdates = (
  readMergeBase: BaseReader,
  changes: ComponentChange[],
  reviewJsx = false,
) =>
  Effect.gen(function* () {
    const result: ComponentChange[] = [];
    const locations = yield* mergeLocations;
    for (const change of changes) {
      const previous = new Map(change.previous?.files.map((file) => [file.path, file]));
      const files: FileChange[] = [];
      for (const file of change.files) {
        if (file.action !== "conflict") {
          files.push(file);
          continue;
        }
        const old = previous.get(file.path);
        if (!old || file.before.hash === null) {
          files.push({ ...file, mergeIssue: !old ? "untracked" : "deleted" });
          continue;
        }
        const base = yield* readMergeBase(old.hash, change.previous?.portableBases);
        if (base === undefined) {
          files.push({ ...file, mergeIssue: "missing_base" });
          continue;
        }
        const local = yield* readPlannedFile(file);
        const { mergeText } = yield* Effect.promise(() => import("@/domain/merge.js"));
        const merged = mergeText(base, local, file.content, !!locations);
        if (merged.locations) locations?.set(mergeKey(change, file.path), merged.locations);
        if ("issue" in merged) {
          const review = reviewJsx && merged.issue === "overlap" && /\.[jt]sx$/i.test(file.path);
          const suggestion = review
            ? (yield* Effect.promise(() => import("@/domain/jsxSuggestion.js"))).suggestJsx(
                base,
                local,
                file.content,
              )
            : undefined;
          files.push({ ...file, mergeIssue: merged.issue, ...(suggestion && { suggestion }) });
        } else if (merged.content === local) files.push({ ...file, action: "sync" });
        else files.push({ ...file, action: "merge", mergedContent: merged.content });
      }
      result.push({ ...change, files });
    }
    return result;
  });
