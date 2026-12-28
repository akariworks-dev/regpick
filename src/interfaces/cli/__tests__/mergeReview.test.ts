import { Effect } from "effect";
import { expect, it } from "vitest";
import type { MergeLocations } from "@/domain/merge.js";
import type { MergeReview } from "@/domain/mergeReview.js";
import { mergeKey, mergeLocations } from "@/planning/merge.js";
import { describeReview, reviewFileLabel } from "../mergeReview.js";

const line = (start: number) => ({ start, end: start + 1 });
const empty = { otherLocal: [], otherRegistry: [] };
const overlap = (i: number) =>
  ({ kind: "overlap", local: line(i), registry: line(i + 1) }) as const;

it("marks deletions at a boundary and withholds unknown line numbers", () => {
  const rows = describeReview({
    sites: [
      { kind: "overlap", local: { start: 0, end: 0 }, registry: line(0) },
      { kind: "ambiguous", local: null, registry: { start: 4, end: 4 } },
      { kind: "insertion", local: { start: 8, end: 10 }, registry: line(9) },
    ],
    ...empty,
  }).join("\n");
  expect(rows).toMatch(/Overlap +local deletion at start \| registry line 1/);
  expect(rows).toMatch(
    /Ambiguous alignment +local position unclear \| registry deletion after line 4/,
  );
  expect(rows).toMatch(/Same insertion point +local lines 9–10 \| registry line 10/);
  expect(rows).not.toMatch(/line 0|Also review/);
  expect(describeReview(null)).toEqual([
    "    Several alignments are possible. Review the whole file.",
  ]);
});

it("limits each list independently and makes omissions visible", () => {
  const offsets = [0, 3, 6, 9, 12];
  const review = {
    sites: offsets.map(overlap),
    otherLocal: offsets.map(line),
    otherRegistry: offsets.concat(15).map(line),
  };
  const rows = describeReview(review).join("\n");
  expect(rows.match(/Overlap/g)).toHaveLength(4);
  expect(rows).toContain("+1 more conflict site\n");
  expect(rows).toMatch(/Also review +local line 1, line 4, line 7, line 10, \+1 more/);
  expect(rows).toMatch(/Also review +registry line 1, line 4, line 7, line 10, \+2 more/);
  expect(rows).not.toMatch(/line 1[34]/);
  expect(describeReview({ ...empty, sites: [...review.sites, overlap(15)] }).join("\n")).toContain(
    "+2 more conflict sites",
  );
});

it("scopes labels to the current source, component and path, including unresolved owners", () => {
  const owner = { source: "ui", name: "button" };
  const file = { path: "shared.tsx", mergeIssue: "overlap" as const };
  const index = new Map<string, MergeLocations>();
  const add = (name: string, review: MergeReview | null) =>
    index.set(mergeKey({ source: owner.source, name }, file.path), {
      local: null,
      registry: null,
      review,
    });
  add("button", { ...empty, sites: [{ ...overlap(1), kind: "adjacent" }] });
  add("card", null);
  add("link", { ...empty, sites: [{ ...overlap(0), kind: "insertion" }] });
  const label = Effect.runSync(Effect.provideService(reviewFileLabel, mergeLocations, index));
  expect(label(owner, file)).toBe("shared.tsx (adjacent edits)");
  expect(label({ source: "ui", item: { name: "card" } }, file)).toBe(
    "shared.tsx (ambiguous alignment)",
  );
  expect(label({ source: "ui", name: "link" }, file)).toBe("shared.tsx (same insertion point)");
  expect(label({ ...owner, source: "other" }, file)).toBe("shared.tsx (overlapping edits)");
  expect(label(owner, { ...file, path: "other.tsx" })).toBe("other.tsx (overlapping edits)");
  expect(label(owner, { ...file, mergeIssue: "missing_base" })).toBe(
    "shared.tsx (no verified merge base)",
  );
  expect(Effect.runSync(reviewFileLabel)(owner, file)).toBe("shared.tsx (overlapping edits)");
});
