import { diffArrays } from "diff";

export type MergeIssue =
  | "untracked"
  | "deleted"
  | "missing_base"
  | "unsupported"
  | "too_large"
  | "overlap";

type Edit = { start: number; end: number; replacement: string[]; uncertain?: boolean };
type MergeResult = { content: string } | { issue: MergeIssue };

// Offsets in the verified original, with an exclusive end. An insertion
// has no original lines. Never copy source text into a location report.
type Range = { start: number; end: number; added: number };
export type MergeLocations = { local: Range[] | null; registry: Range[] | null };
const maxEdits = 2048;
const timeBudget = 500;

// Matches are one-based column numbers, 0 for a deletion and -1 for an
// ambiguous match. Group each run between stable anchors into one edit.
function anchoredEdits(other: string[], matches: Int32Array) {
  const edits: Edit[] = [];
  let start = 0,
    next = 0,
    uncertain = false;
  for (let i = 0; i <= matches.length; i++) {
    const column = i === matches.length ? other.length + 1 : matches[i];
    if (column < 0) uncertain = true;
    if (column <= 0) continue;
    if (i !== start || column - 1 !== next)
      edits.push({ start, end: i, replacement: other.slice(next, column - 1), uncertain });
    start = i + 1;
    next = column;
    uncertain = false;
  }
  return edits;
}

// For pure insertions or deletions the shorter text is a subsequence.
// A line has a unique position exactly when its earliest and latest
// placements agree. This case needs only two linear scans.
function subsequence(base: string[], other: string[]) {
  const adding = base.length < other.length;
  const [short, long] = adding ? [base, other] : [other, base];
  const earliest = new Uint16Array(short.length);
  for (let i = 0, j = 0; i < short.length; i++) {
    while (j < long.length && short[i] !== long[j]) j++;
    if (j === long.length) return;
    earliest[i] = j++;
  }
  const matches = new Int32Array(base.length);
  for (let i = short.length - 1, j = long.length - 1; i >= 0; i--, j--) {
    while (long[j] !== short[i]) j--;
    matches[adding ? i : j] = j === earliest[i] ? (adding ? j : i) + 1 : -1;
  }
  return matches;
}

// A diff from each end can pick the very same alignment even when another
// shortest edit script deletes or moves a repeated line. Keep only matches
// shared by every shortest script, so neither side can relocate an edit.
function stableMatches(base: string[], other: string[], removed: number, deadline: number) {
  if (performance.now() > deadline) return;
  const added = other.length - base.length + removed;
  // At (i,j) the offset j-i is bounded by the total deletions and insertions.
  // Store one byte of predecessor flags per reachable cell inside that band
  // and a single row of costs. At most 20,001 * 2,049 bytes of flags.
  const width = removed + added + 1;
  const paths = new Uint8Array((base.length + 1) * width);
  const costs = new Uint16Array(width);
  const drop = 1,
    insert = 2,
    match = 4,
    visited = 8;
  for (let i = 0; i <= base.length; i++) {
    if (performance.now() > deadline) return;
    const end = Math.min(other.length, i + added);
    for (let j = Math.max(0, i - removed); j <= end; j++) {
      if (!i && !j) continue;
      const k = j - i + removed;
      const deletion = i && k + 1 < width ? costs[k + 1] + 1 : Infinity;
      const insertion = j && k ? costs[k - 1] + 1 : Infinity;
      const same = i && j && base[i - 1] === other[j - 1] ? costs[k] : Infinity;
      const best = Math.min(deletion, insertion, same);
      costs[k] = best;
      paths[i * width + k] =
        (best === deletion ? drop : 0) |
        (best === insertion ? insert : 0) |
        (best === same ? match : 0);
    }
  }

  // Walk the optimal paths backwards without enumerating them. Every path
  // consumes base line i once, either deleting it or matching one column.
  paths[base.length * width + added] |= visited;
  const matches = new Int32Array(base.length);
  for (let i = base.length; i > 0; i--) {
    if (performance.now() > deadline) return;
    let column = 0,
      ambiguous = false;
    const start = Math.max(0, i - removed);
    for (let j = Math.min(other.length, i + added); j >= start; j--) {
      const index = i * width + j - i + removed;
      const flags = paths[index];
      if (!(flags & visited)) continue;
      if (flags & insert) paths[index - 1] |= visited;
      if (flags & drop) {
        paths[index - width + 1] |= visited;
        ambiguous = true;
      }
      if (flags & match) {
        paths[index - width] |= visited;
        if (column) ambiguous = true;
        column = j;
      }
    }
    if (column) matches[i - 1] = ambiguous ? -1 : column;
  }
  return matches;
}

function alignments(base: string[], other: string[]) {
  const deadline = performance.now() + timeBudget;
  if (base.length !== other.length) {
    if (Math.abs(base.length - other.length) > maxEdits) return;
    const matches = subsequence(base, other);
    if (matches) return [anchoredEdits(other, matches)];
  }
  const parts = diffArrays(base, other, { timeout: timeBudget, maxEditLength: maxEdits });
  if (!parts) return;
  const removed = parts.reduce((sum, part) => sum + (part.removed ? part.count : 0), 0);
  const candidates: Edit[][] = [];
  if (base.length === other.length) {
    // When replacements at the original line numbers are a shortest
    // edit script, prefer them. Otherwise two changes in a run of equal
    // lines can look like distinct insertions and one shared deletion.
    const replacements: Edit[] = [];
    for (let i = 0; i < base.length; i++) {
      if (base[i] === other[i]) continue;
      replacements.push({ start: i, end: i + 1, replacement: [other[i]] });
      if (replacements.length * 2 > maxEdits) return;
    }
    if (replacements.length === removed) return [replacements];
    // A shorter diff can imply a move. Require the same result under
    // in-place edits so a shifted match cannot relocate another edit.
    candidates.push(replacements);
  }
  const matches = stableMatches(base, other, removed, deadline);
  if (!matches) return;
  candidates.push(anchoredEdits(other, matches));
  return candidates;
}

const lines = (text: string) => (text ? text.split(/(?<=\n)/) : []);

function locations(variants: Edit[][]): Range[] | null {
  // Two alignments can agree on the result without agreeing on the lines.
  if (variants.length !== 1 || variants[0].some((edit) => edit.uncertain)) return null;
  const ranges: Range[] = [];
  for (const { start, end, replacement } of variants[0]) {
    const previous = ranges.at(-1);
    if (previous && previous.end === start) {
      previous.end = end;
      previous.added += replacement.length;
    } else ranges.push({ start, end, added: replacement.length });
  }
  return ranges;
}

export function mergeText(
  base: string,
  local: string,
  incoming: string,
  reportLocations = false,
): MergeResult & { locations?: MergeLocations } {
  const texts = [base, local, incoming];
  if (texts.some((text) => Buffer.byteLength(text) > 1024 * 1024)) return { issue: "too_large" };
  if (texts.some((text) => text.includes("\0") || text.includes("\ufffd")))
    return { issue: "unsupported" };
  const [original, customized, updated] = texts.map(lines);
  if (Math.max(original.length, customized.length, updated.length) > 20_000)
    return { issue: "too_large" };
  const left = alignments(original, customized);
  const right = alignments(original, updated);
  if (!left || !right) return { issue: "too_large" };
  if (local === incoming) return { content: local };
  const result = mergeAlignments(original, left, right);
  return reportLocations
    ? { ...result, locations: { local: locations(left), registry: locations(right) } }
    : result;
}

function mergeAlignments(original: string[], left: Edit[][], right: Edit[][]): MergeResult {
  let content: string | undefined;
  for (const localEdits of left) {
    for (const registryEdits of right) {
      const merged = applyEdits(original, localEdits, registryEdits);
      if (merged === undefined || (content !== undefined && content !== merged))
        return { issue: "overlap" };
      content = merged;
    }
  }
  return content === undefined ? { issue: "overlap" } : { content };
}

function applyEdits(original: string[], left: Edit[], right: Edit[]) {
  const changes = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
  const output: string[] = [];
  let previous: Edit | undefined;
  for (const edit of changes) {
    if (previous && edit.start <= previous.end) {
      // An ambiguous hunk needs a stable boundary, even when both sides
      // produced the same bytes or its net line count stayed the same.
      if (previous.uncertain || edit.uncertain) return;
      if (
        edit.start === previous.start &&
        edit.end === previous.end &&
        edit.replacement.join("") === previous.replacement.join("")
      )
        continue;
      // Adjacent one-for-one replacements address distinct lines. When
      // either edit changes the line count, require an unchanged anchor.
      if (
        edit.start < previous.end ||
        edit.end - edit.start !== edit.replacement.length ||
        previous.end - previous.start !== previous.replacement.length
      )
        return;
    }
    output.push(...original.slice(previous?.end ?? 0, edit.start), ...edit.replacement);
    previous = edit;
  }
  output.push(...original.slice(previous?.end ?? 0));
  return output.join("");
}
