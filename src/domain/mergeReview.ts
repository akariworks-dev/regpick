// Edits use half-open offsets in the verified original. Review spans use
// half-open offsets in the actual file on each side, after earlier edits.
export type Edit = { start: number; end: number; replacement: string[]; uncertain?: boolean };
export type ReviewSpan = { start: number; end: number } | null;
type Site = {
  kind: "overlap" | "adjacent" | "insertion" | "ambiguous";
  local: ReviewSpan;
  registry: ReviewSpan;
};
export type MergeReview = {
  sites: Site[];
  otherLocal: ReviewSpan[];
  otherRegistry: ReviewSpan[];
};

const changesLength = (edit: Edit) => edit.end - edit.start !== edit.replacement.length;

// Use the very same rule for applying a merge and locating its blockers.
// Adjacent replacements of equal length address distinct lines. Insertions,
// deletions and uncertain regions need a stable line between the two edits.
export function editRelation(a: Edit, b: Edit): Site["kind"] | "shared" | undefined {
  if (a.end < b.start || b.end < a.start) return;
  if (a.uncertain || b.uncertain) return "ambiguous";
  if (a.start === b.start && a.end === b.end) {
    if (a.replacement.join("") === b.replacement.join("")) return "shared";
    if (a.start === a.end) return "insertion";
  }
  if (a.end === b.start || b.end === a.start)
    return changesLength(a) || changesLength(b) ? "adjacent" : undefined;
  return "overlap";
}

function positions(edits: Edit[]) {
  let shift = 0;
  return edits.map((edit) => {
    const start = edit.start + shift;
    const end = start + edit.replacement.length;
    // Even when a repeated line has no unique position, the offset at
    // the next stable anchor is known.
    shift = end - edit.end;
    return edit.uncertain ? null : { start, end };
  });
}

function otherEdits(spans: ReviewSpan[], paired: Set<number>) {
  const result: ReviewSpan[] = [];
  for (const [index, span] of spans.entries()) {
    if (paired.has(index)) continue;
    const prev = result.at(-1);
    if (
      prev &&
      span &&
      prev.end === span.start &&
      prev.start !== prev.end &&
      span.start !== span.end
    )
      prev.end = span.end;
    else result.push(span);
  }
  return result;
}

// Only called for a blocked terminal preview. Each side is already ordered
// and internally disjoint. Visit touching pairs, including one large edit
// spanning several smaller edits. No source text leaves this function.
export function reviewConflicts(left: Edit[][], right: Edit[][]): MergeReview | null {
  if (left.length !== 1 || right.length !== 1) return null;
  const [ours] = left;
  const [theirs] = right;
  const local = positions(ours);
  const registry = positions(theirs);
  const pairedLocal = new Set<number>();
  const pairedRegistry = new Set<number>();
  const sites: Site[] = [];
  let first = 0;
  for (const [i, a] of ours.entries()) {
    while (first < theirs.length && theirs[first].end < a.start) first++;
    for (let j = first; j < theirs.length && theirs[j].start <= a.end; j++) {
      const kind = editRelation(a, theirs[j]);
      if (!kind) continue;
      pairedLocal.add(i);
      pairedRegistry.add(j);
      if (kind === "shared") continue;
      const l = local[i];
      const r = registry[j];
      const prev = sites.at(-1);
      // One side can replace a block while the other side has one edit
      // per line. Count the contiguous block once in both directions.
      if (
        kind === "overlap" &&
        prev?.kind === kind &&
        l &&
        r &&
        prev.local &&
        prev.registry &&
        prev.local.end >= l.start &&
        prev.registry.end >= r.start
      ) {
        prev.local = { start: prev.local.start, end: l.end };
        prev.registry = { start: prev.registry.start, end: r.end };
      } else sites.push({ kind, local: l, registry: r });
    }
  }
  if (!sites.length) return null;
  return {
    sites,
    otherLocal: otherEdits(local, pairedLocal),
    otherRegistry: otherEdits(registry, pairedRegistry),
  };
}
