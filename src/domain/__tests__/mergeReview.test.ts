import { expect, it } from "vitest";
import { mergeText } from "../merge.js";

const span = (start: number, end = start + 1) => ({ start, end });
const lines = (...values: string[]) => values.join("\n") + "\n";

function review(base: string, local: string, registry: string) {
  const result = mergeText(base, local, registry, true);
  expect(result).toMatchObject({ issue: "overlap" });
  expect(mergeText(base, local, registry)).toEqual({ issue: "overlap" });
  return result.locations?.review;
}

it("locates a conflict in each file after different insertions and deletions", () => {
  const base = lines("title", "heading", "anchor", "private old text", "gap", "end");
  const local = lines("intro", "title", "heading", "anchor", "mine", "gap", "end");
  const registry = lines("title", "anchor", "new", "extra", "more", "gap", "footer");
  const result = review(base, local, registry);
  expect(result).toEqual({
    sites: [{ kind: "overlap", local: span(4), registry: span(2, 5) }],
    otherLocal: [span(0)],
    otherRegistry: [span(1, 1), span(6)],
  });
  expect(JSON.stringify(result)).not.toMatch(/private|mine|extra|footer/);
  expect(review(base, registry, local)).toEqual({
    sites: [{ kind: "overlap", registry: span(4), local: span(2, 5) }],
    otherRegistry: [span(0)],
    otherLocal: [span(1, 1), span(6)],
  });
});

it("separates adjacent edits, competing insertions and a deleted line", () => {
  const base = lines("first", "a", "b", "c", "d", "e", "last");
  const local = lines("mine", "a", "b", "one", "extra", "c", "d", "last");
  const registry = lines("first", "added", "a", "b", "two", "c", "d", "new", "last");
  expect(review(base, local, registry)).toEqual({
    sites: [
      { kind: "adjacent", local: span(0), registry: span(1) },
      { kind: "insertion", local: span(3, 5), registry: span(4) },
      { kind: "overlap", local: span(7, 7), registry: span(7) },
    ],
    otherLocal: [],
    otherRegistry: [],
  });
});

it("keeps precise sites outside ambiguous runs and withholds the uncertain side", () => {
  const base = lines("a", "a", "a", "b", "c");
  const local = lines("a", "a", "b", "mine");
  expect(review(base, local, lines("x", "a", "a", "b", "new"))).toEqual({
    sites: [
      { kind: "ambiguous", local: null, registry: span(0) },
      { kind: "overlap", local: span(3), registry: span(4) },
    ],
    otherLocal: [],
    otherRegistry: [],
  });
  expect(review(base, local, lines("a", "a", "a", "b", "new"))).toEqual({
    sites: [{ kind: "overlap", local: span(3), registry: span(4) }],
    otherLocal: [null],
    otherRegistry: [],
  });
});

it("withholds the whole focus when a move competes with an in-place alignment", () => {
  expect(review(lines("a", "b", "c"), lines("b", "c", "a"), lines("a", "mine", "c"))).toBeNull();
});

it("excludes shared replacements and joins consecutive lines of the same overlap", () => {
  const base = lines("a", "b", "c", "d", "e", "f");
  const local = lines("same", "x", "y", "d", "e", "ours");
  const registry = lines("same", "X", "Y", "D", "E", "f");
  expect(review(base, local, registry)).toEqual({
    sites: [{ kind: "overlap", local: span(1, 3), registry: span(1, 3) }],
    otherLocal: [span(5)],
    otherRegistry: [span(3, 5)],
  });
});

it("handles an empty original and a deletion at the start without inventing line zero", () => {
  expect(review("", "ours", "theirs")?.sites).toEqual([
    { kind: "insertion", local: span(0), registry: span(0) },
  ]);
  expect(review("first\r\nlast", "last", "NEW\r\nlast")?.sites).toEqual([
    { kind: "overlap", local: span(0, 0), registry: span(0) },
  ]);
});

it("counts a wide rewrite against consecutive edits once but keeps separate sites across gaps", () => {
  const base = lines("start", "a", "b", "c", "d", "end");
  const rewrite = lines("start", "new", "end");
  const local = lines("start", "A", "B", "c", "D", "end");
  const sites = [
    { kind: "overlap", local: span(1, 3), registry: span(1) },
    { kind: "overlap", local: span(4), registry: span(1) },
  ];
  expect(review(base, local, rewrite)?.sites).toEqual(sites);
  expect(review(base, rewrite, local)?.sites).toEqual(
    sites.map(({ kind, local, registry }) => ({ kind, local: registry, registry: local })),
  );
});
