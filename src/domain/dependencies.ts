import path from "node:path";
import Range from "semver/classes/range.js";
import type { DependencyPlan } from "./models/plan.js";
import type { DependencyIssue } from "./models/resultFields.js";
import { parseSpec, type PackageResource } from "./resources.js";
import { intersectRanges } from "./versionRanges.js";

type Requirement = DependencyIssue["requirements"][number];

// A manifest may supply package specs, never package manager flags.
export function isPackageSpec(spec: string) {
  const value = spec.trim();
  return value.length > 0 && !value.startsWith("-") && !spec.includes("\0") && !/[\r\n]/.test(spec);
}

// For a standalone path or URL the manager learns the name from the source
// and writes it as a key in package.json. Match that source without guessing
// a package name from a directory, a repository or a workspace wildcard.
function sourceKey(spec: string) {
  if (spec.startsWith("file:") && !spec.startsWith("file://"))
    return "file:" + path.normalize(spec.slice(5));
  if (/^(?:\.{1,2}[\\/]|\/|[a-z]:[\\/])/i.test(spec)) return "file:" + path.normalize(spec);
  if (
    /^(?:https?:\/\/|git(?:\+[\w.-]+)?:\/\/|git@[^:]+:|(?:github|gitlab|bitbucket|link|portal|file):|[\w.-]+\/)/i.test(
      spec,
    )
  )
    return spec;
}

function resolveVersion(requirements: Requirement[], declared?: string) {
  const versions = new Set(requirements.map((r) => r.version).filter((v) => v !== undefined));
  if (!versions.size) return {};
  if (declared !== undefined) versions.add(declared);
  const ranges: Range[] = [];
  const opaque: string[] = [];
  for (const version of versions) {
    try {
      ranges.push(new Range(version));
    } catch {
      opaque.push(version);
    }
  }
  const common = ranges.length ? intersectRanges(ranges) : undefined;
  if (ranges.length && !common) return { reason: "incompatible" as const };
  if (opaque.length && versions.size > 1) {
    // Don't silently replace e.g. a project's workspace link with a registry version.
    return { reason: declared === undefined ? ("ambiguous" as const) : ("unverified" as const) };
  }
  return { version: opaque[0] ?? common };
}

function packageNames(plans: Iterable<Partial<DependencyPlan>>) {
  const names = new Set<string>();
  for (const plan of plans) {
    for (const spec of plan.dependencies ?? []) names.add(parseSpec(spec).name);
    for (const spec of plan.devDependencies ?? []) names.add(parseSpec(spec).name);
  }
  return names;
}

export type PackageSelection = {
  check: Iterable<Partial<DependencyPlan>>;
  install: readonly DependencyPlan[];
  previous?: ReadonlyMap<string, string>;
};

type Manifest = {
  readonly declared: ReadonlyMap<string, string>;
  readonly sources: ReadonlySet<string>;
};

export type PackageContext = Manifest & {
  readonly selection?: {
    readonly previous?: Manifest;
    readonly checked: ReadonlySet<string>;
    readonly requested: ReadonlySet<string>;
  };
};

function manifest(declared: ReadonlyMap<string, string>): Manifest {
  return {
    declared,
    sources: new Set(Array.from(declared.values(), sourceKey).filter((key) => key !== undefined)),
  };
}

// Resolve the selection and source aliases once, even for large dependency graphs.
export function packageContext(
  declared: ReadonlyMap<string, string>,
  selection?: PackageSelection,
): PackageContext {
  return {
    ...manifest(declared),
    selection: selection && {
      previous: selection.previous && manifest(selection.previous),
      checked: packageNames(selection.check),
      requested: packageNames(selection.install),
    },
  };
}

export type PackageDecision =
  | { action: "keep" }
  | { action: "missing" }
  | { action: "install"; section: keyof DependencyPlan; spec: string }
  | { action: "issue"; issue: DependencyIssue };

export function decidePackage(
  { name, next }: PackageResource,
  { selection, sources, declared }: PackageContext,
): PackageDecision {
  // Releasing the last requirement never grants permission to uninstall.
  if (!next.length) return { action: "keep" };
  const source = next[0].version === undefined && sourceKey(name);
  if (source && sources.has(source)) return { action: "keep" };
  const current = declared.get(name);
  // A root manifest edit can change the requirements of a retained owner.
  // Check changed declarations without authorizing extra package commands.
  const previous = selection?.previous;
  const changed =
    previous &&
    (previous.declared.get(name) !== current || (source && previous.sources.has(source)));
  if (selection && !selection.checked.has(name) && !changed) return { action: "keep" };
  if (changed && current === undefined && !selection?.requested.has(name))
    return { action: "missing" };
  const requirements = next.map(({ component, source, version }) => ({
    component,
    ...(source !== undefined && { source }),
    ...(version !== undefined && { version }),
  }));
  const { version, reason } = resolveVersion(requirements, current);
  if (reason)
    return {
      action: "issue",
      issue: {
        package: name,
        ...(current !== undefined && { declared: current }),
        requirements,
        reason,
      },
    };
  if (current !== undefined || (selection && !selection.requested.has(name)))
    return { action: "keep" };
  return {
    action: "install",
    section: next[0].section,
    spec: version ? name + "@" + version : name,
  };
}
