import { expect, it } from "vitest";
import { mergeText } from "../merge.js";

it("reports each side in original coordinates without retaining source lines", () => {
  const original = "a\nb\nc\nd\n";
  const local = "new\na\nb\nc\nd\n";
  const registry = "a\nb\n";
  expect(mergeText(original, local, registry, true)).toEqual({
    content: "new\na\nb\n",
    locations: {
      local: [{ start: 0, end: 0, added: 1 }],
      registry: [{ start: 2, end: 4, added: 0 }],
    },
  });
  expect(mergeText(original, "a\nB\nC\nd\n", "a\nb\nD\nd\n", true)).toEqual({
    issue: "overlap",
    locations: {
      local: [{ start: 1, end: 3, added: 2 }],
      registry: [{ start: 2, end: 3, added: 1 }],
      review: {
        sites: [{ kind: "overlap", local: { start: 2, end: 3 }, registry: { start: 2, end: 3 } }],
        otherLocal: [{ start: 1, end: 2 }],
        otherRegistry: [],
      },
    },
  });
});

it("withholds ambiguous locations even if another region merges cleanly", () => {
  const base = "a\na\na\nb\nc\n";
  const local = "a\na\nb\nc\n";
  const registry = "a\na\na\nb\nY\n";
  expect(mergeText(base, local, registry, true)).toEqual({
    content: "a\na\nb\nY\n",
    locations: { local: null, registry: [{ start: 4, end: 5, added: 1 }] },
  });
  expect(mergeText(base, local, "x\na\na\nb\nc\n", true)).toMatchObject({
    issue: "overlap",
    locations: { local: null },
  });
  expect(mergeText(base, local, "\0", true)).toEqual({ issue: "unsupported" });
});

it.each([
  ["a\nb\nc", "one\nb\nc", "a\nb\ntwo", "one\nb\ntwo"],
  ["a\nb\n", "a\nB\n", "A\nb\n", "A\nB\n"],
  ["a\nb\nc", "b\nc", "a\nb\n", "b\n"],
  ["one\ntwo\n", "header\none\ntwo\n", "one\ntwo\nfooter", "header\none\ntwo\nfooter"],
  ["a\nb\nc\n", "A\nb\nC\n", "A\nb\nc\n", "A\nb\nC\n"],
  ["a\nb\nc\n", "new\na\nb\nC\n", "new\na\nB\nc\n", "new\na\nB\nC\n"],
  ["a\na\na\n", "X\na\na\n", "a\nY\na\n", "X\nY\na\n"],
  ["a\na\na\nb\nc\n", "a\na\nb\nc\n", "a\na\na\nb\nY\n", "a\na\nb\nY\n"],
  ["\ufeff👋\r\nb\r\nc", "\ufeffŻ\r\nb\r\nc", "\ufeff👋\r\nb\r\nC\r\n", "\ufeffŻ\r\nb\r\nC\r\n"],
  ["", "new", "", "new"],
  ["text", "", "", ""],
])(
  "combines independent edits and keeps shared edits once (#%#)",
  (base, local, incoming, content) => {
    expect(mergeText(base, local, incoming)).toEqual({ content });
    expect(mergeText(base, incoming, local)).toEqual({ content });
  },
);

it.each([
  ["a", "local", "remote"],
  ["a\nb", "local\nb", "a\nlocal\nb"],
  ["a\nb", "b", "changed\nb"],
  ["a\nb\nc", "a\nB\nc", "x\nc"],
  ["start\nend", "start\none\nend", "start\ntwo\nend"],
  ["", "local", "remote"],
  ["a\nb\nc\n", "a\nc\n", "a\nb\n"],
  ["a\na\na\n", "a\na\n", "b\na\na\n"],
  ["c\nb\na\na\nb\nc\n", "c\nb\na\nb\nb\nc\n", "c\nb\nc\na\na\nb\n"],
])("leaves overlapping or ambiguous edits unresolved (#%#)", (base, local, incoming) => {
  expect(mergeText(base, local, incoming)).toEqual({ issue: "overlap" });
  expect(mergeText(base, incoming, local)).toEqual({ issue: "overlap" });
});

const block = (lines: string) => [...lines].map((line) => line + "\n").join("");

it.each([
  // A diff from either end places X fourth, but it could appear first.
  ["BABAA", "BXBAA", "AABABA"],
  // One shortest script deletes the edited line, another retains it.
  ["AABAAA", "AXBAAA", "BAABA"],
  // Identical or adjacent ambiguous regions still need an unchanged anchor.
  ["BA", "BBA", "BBAB"],
  ["BCBCCA", "CBBCCA", "BCBCAC"],
  ["AABBABB", "AABABB", "AABACB"],
])("does not choose between competing histories of %s", (source, left, right) => {
  const [base, local, incoming] = [source, left, right].map(block);
  expect(mergeText(base, local, incoming)).toEqual({ issue: "overlap" });
  expect(mergeText(base, incoming, local)).toEqual({ issue: "overlap" });
});

it("keeps edits on both sides of an ambiguous region when separate lines anchor them", () => {
  const base = block("HLBABAART");
  const local = block("XLBABAARY");
  const incoming = block("HLAABABART");
  const content = block("XLAABABARY");
  expect(mergeText(base, local, incoming)).toEqual({ content });
  expect(mergeText(base, incoming, local)).toEqual({ content });
});

it("handles an insertion or deletion at the edit limit in a long file", () => {
  const source = Array.from({ length: 16000 }, (_, i) => i + "\n").join("");
  const edited = source.replace("0\n", "edit\n");
  const tail = "extra\n".repeat(2048);
  expect(mergeText(source, edited, source + tail)).toEqual({ content: edited + tail });
  expect(mergeText(source + tail, edited + tail, source)).toEqual({ content: edited });
});

it("respects file, line and edit limits before writing anything", () => {
  expect(mergeText("a", "Ż".repeat(524289), "b")).toEqual({ issue: "too_large" });
  expect(mergeText("\n".repeat(20001), "a", "b")).toEqual({ issue: "too_large" });
  expect(mergeText("a", "x\n".repeat(2049), "b")).toEqual({ issue: "too_large" });
  expect(mergeText("a", "binary\0", "b")).toEqual({ issue: "unsupported" });
  expect(mergeText("a", "b", "\ufffd")).toEqual({ issue: "unsupported" });
});

it("keeps the original line numbers for replacements among repeated lines", () => {
  for (let mask = 0; mask < 32; mask++) {
    const base: string[] = Array.from({ length: 5 }, (_, i) => (mask & (1 << i) ? "}\n" : "\n"));
    for (let i = 0; i < base.length; i++) {
      for (let j = 0; j < base.length; j++) {
        const left = base.with(i, "local\n");
        const right = base.with(j, "registry\n");
        const result = mergeText(base.join(""), left.join(""), right.join(""));
        expect(result).toEqual(
          i === j ? { issue: "overlap" } : { content: left.with(j, "registry\n").join("") },
        );
      }
    }
  }
});

it("preserves every line for different pairs of changes in a longer source file", () => {
  const base = Array.from({ length: 20 }, (_, i) => "line " + i + "\n");
  for (let i = 0; i < base.length; i++) {
    for (let j = 0; j < base.length; j++) {
      if (i === j) continue;
      const local = base.with(i, "local\n");
      const incoming = base.with(j, "incoming\n");
      expect(mergeText(base.join(""), local.join(""), incoming.join(""))).toEqual({
        content: local.with(j, "incoming\n").join(""),
      });
    }
  }
});
