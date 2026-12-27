import path from "node:path";
import type { InspectionResult } from "../domain/models/inspection.js";
import type { update } from "../domain/models/preview.js";
import { isLocalSource, manifestLocation } from "../domain/registrySource.js";

type Installed = InspectionResult["components"][number];

// Planning groups equivalent sources under the first stored spelling. Resolve
// aliases without using the collector's working directory or touching disk.
function identity(source: string, name: string) {
  const manifest = manifestLocation(source);
  return JSON.stringify([isLocalSource(source) ? path.normalize(manifest) : manifest, name]);
}

// A checkout may have installed one sibling by absolute path and another
// by relative path. The v1 reports omit cwd. Allow this only for an
// unambiguous sibling of a directly matched root in the same source group.
function possibleAlias(source: string, other: string) {
  if (!isLocalSource(source) || !isLocalSource(other)) return false;
  const a = path.normalize(manifestLocation(source));
  const b = path.normalize(manifestLocation(other));
  if (path.isAbsolute(a) === path.isAbsolute(b)) return false;
  const [absolute, relative] = path.isAbsolute(a) ? [a, b] : [b, a];
  return absolute.endsWith(path.sep + relative.replace(/^(?:\.\.[\\/])+/, ""));
}

// A healthy inspection covers the whole checkout. The preview can select a
// subset and introduce dependencies that have no installed record yet.
export function matchesInspection(inspection: InspectionResult, plan?: typeof update.Type) {
  const installed = new Map<string, Installed>();
  const byName = new Map<string, Installed | undefined>();
  const paths = new Map<string, { owner: Installed; modified: boolean }>();
  for (const component of inspection.components) {
    if (!component.source || !component.name) return false;
    const key = identity(component.source, component.name);
    if (installed.has(key)) return false;
    installed.set(key, component);
    byName.set(component.name, byName.has(component.name) ? undefined : component);
    for (const file of component.files) {
      if (file.status === "skipped") continue;
      if (
        !file.path ||
        file.status === "missing" ||
        file.status === "unknown" ||
        paths.has(file.path)
      )
        return false;
      paths.set(file.path, { owner: component, modified: file.status === "modified" });
    }
  }
  if (!plan) return true;
  const matched = new Set<string>();
  const aliases = new Set<string>();
  function lookup(source: string, name: string) {
    const direct = installed.get(identity(source, name));
    if (direct) {
      matched.add(source);
      return direct;
    }
    const sibling = byName.get(name);
    if (sibling?.source && possibleAlias(source, sibling.source)) {
      aliases.add(source);
      return sibling;
    }
  }
  for (const change of plan.components) {
    const previous = lookup(change.source, change.name);
    if ((previous?.version ?? null) !== change.currentVersion) return false;
    const details = new Set<string>();
    for (const { path, action } of change.files.details) {
      if (!path || details.has(path)) return false;
      details.add(path);
      const file = paths.get(path);
      if (file && (file.owner !== previous || action === "create")) return false;
      // A merge or sync consumes a local edit relative to a tracked original.
      // The same version in a clean checkout cannot supply that evidence.
      if ((action === "merge" || action === "sync") && !file?.modified) return false;
      if ((action === "preserve" || action === "untrack") && !file) return false;
    }
    // Removed paths still appear in the preview as untrack actions.
    if (
      !plan.skipped.length &&
      previous?.files.some((f) => f.status !== "skipped" && !details.has(f.path))
    )
      return false;
  }
  for (const item of plan.provenance ?? []) {
    if (item.changed) continue;
    const previous = lookup(item.source, item.component);
    if (!previous) return false;
    // An unversioned item keeps the installed version. A legacy record can
    // omit the version, which planComponent treats as 0.0.0.
    if (item.version !== null && item.version !== (previous.version ?? "0.0.0")) return false;
  }
  return (!plan.provenance?.length || matched.size > 0) && aliases.isSubsetOf(matched);
}
