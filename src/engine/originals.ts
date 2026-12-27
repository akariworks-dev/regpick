import type { ComponentChange } from "@/domain/changeSet.js";
import type { InstalledComponent } from "@/domain/models/state.js";

// Only approved registry content with the recorded hash can supply a base.
// A partial add may keep an older tracked file without loading it. Another
// approved file in the same portable batch can supply the identical bytes.
export function collectBases(changes: readonly ComponentChange[], includePrivate: boolean) {
  const local = new Map<string, string>();
  const portable = new Map<string, string>();
  const retained: InstalledComponent["files"] = [];
  for (const change of changes) {
    const entries = change.record.portableBases ? portable : local;
    if (entries === local && !includePrivate) continue;
    const tracked = new Map(change.record.files.map((file) => [file.path, file]));
    for (const file of change.files) {
      if (tracked.get(file.path)?.hash !== file.hash) continue;
      entries.set(file.hash, file.content);
      tracked.delete(file.path);
    }
    if (entries === portable) for (const file of tracked.values()) retained.push(file);
  }
  return {
    local,
    portable,
    retained: retained.filter((file) => !file.hash || !portable.has(file.hash)),
  };
}
