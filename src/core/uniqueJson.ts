import { visit } from "jsonc-parser";
import { decodeUtf8 } from "./text.js";

// JSON.parse keeps the last value of a repeated key. Check decoded property
// names at every depth before a schema or a collector can trust that value.
export function parseUniqueJson(
  text: string,
  duplicate = () => new Error("Duplicate JSON property."),
) {
  const raw: unknown = JSON.parse(text);
  // A byte-for-byte JSON round trip proves no key was discarded.
  if (text === JSON.stringify(raw, null, text.startsWith("{\n  ") ? 2 : undefined)) return raw;
  const stack: Set<string>[] = [];
  visit(text, {
    onObjectBegin() {
      stack.push(new Set());
    },
    onObjectProperty(name) {
      const keys = stack.at(-1)!;
      if (keys.has(name)) throw duplicate();
      keys.add(name);
    },
    onObjectEnd() {
      stack.pop();
    },
  });
  return raw;
}

// Review inputs accept a leading BOM. Candidate digests still cover every byte.
export function parseReviewJson(bytes: Uint8Array | string) {
  return parseUniqueJson(decodeUtf8(bytes).replace(/^\uFEFF/, ""));
}
