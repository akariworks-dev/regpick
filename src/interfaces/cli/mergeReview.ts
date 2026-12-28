import { Effect } from "effect";
import type { MergeLocations } from "@/domain/merge.js";
import type { MergeReview, ReviewSpan } from "@/domain/mergeReview.js";
import type { PreviewFile } from "@/domain/models/preview.js";
import { describeFile, mergeKey, mergeLocations, type MergeOwner } from "@/planning/merge.js";
import { countLabel } from "../terminal.js";

const limit = 4;
const lineRange = (start: number, end: number) =>
  end === start + 1 ? "line " + end : `lines ${start + 1}–${end}`;
const boundary = (start: number) => (start ? "after line " + start : "at start");

export function describeEdits(ranges: MergeLocations["local"]) {
  if (!ranges) return "ambiguous line positions";
  const visible = ranges.slice(0, limit).map(({ start, end, added }) => {
    if (start === end) return "inserted " + countLabel(added, "line") + " " + boundary(start);
    return (added === 0 ? "deleted " : "changed ") + lineRange(start, end);
  });
  if (ranges.length > limit) visible.push(`+${ranges.length - limit} more`);
  return visible.join(", ");
}

function position(span: ReviewSpan) {
  if (!span) return "position unclear";
  const { start, end } = span;
  return start === end ? "deletion " + boundary(start) : lineRange(start, end);
}

const labels = {
  overlap: "Overlap",
  adjacent: "Adjacent edits",
  insertion: "Same insertion point",
  ambiguous: "Ambiguous alignment",
};

// The v1 result groups these cases under "overlap". When a terminal has
// the actual alignments, avoid calling two adjacent lines the same edit.
export const reviewFileLabel = Effect.map(
  mergeLocations,
  (index) => (owner: MergeOwner, file: Pick<PreviewFile, "path" | "mergeIssue">) => {
    if (file.mergeIssue !== "overlap") return describeFile(file);
    const review = index?.get(mergeKey(owner, file.path))?.review;
    if (review === undefined) return describeFile(file);
    if (!review) return file.path + " (ambiguous alignment)";
    const kinds = new Set(review.sites.map((site) => site.kind));
    if (kinds.size > 1) return file.path + " (multiple conflicts)";
    const kind = review.sites[0].kind;
    return kind === "overlap"
      ? describeFile(file)
      : file.path + " (" + labels[kind].toLowerCase() + ")";
  },
);

// These numbers refer to the two files in the patch, not the original.
// Bound each list independently so distant collisions remain visible even
// when lots of unrelated lines changed first.
export function describeReview(review: MergeReview | null) {
  if (!review) return ["    Several alignments are possible. Review the whole file."];
  const { sites, otherLocal, otherRegistry } = review;
  const visible = sites.slice(0, limit);
  const width =
    Math.max("Also review".length, ...visible.map(({ kind }) => labels[kind].length)) + 2;
  const lines = visible.map(
    ({ kind, local, registry }) =>
      `      ${labels[kind].padEnd(width)}local ${position(local)} | registry ${position(registry)}`,
  );
  if (sites.length > limit)
    lines.push("      +" + countLabel(sites.length - limit, "more conflict site"));
  for (const [name, spans] of [
    ["local", otherLocal],
    ["registry", otherRegistry],
  ] as const) {
    if (!spans.length) continue;
    const positions = spans.slice(0, limit).map(position);
    if (spans.length > limit) positions.push(`+${spans.length - limit} more`);
    lines.push(`      ${"Also review".padEnd(width)}${name} ${positions.join(", ")}`);
  }
  if (visible.some((site) => site.kind === "adjacent"))
    lines.push("    A line count changed. These edits need an unchanged line between them.");
  if (otherLocal.length || otherRegistry.length)
    lines.push("    Review the whole file, including changes outside the conflict.");
  return lines;
}
